import type { HookEvent } from './hook_registry.js';
import { registerHook } from './hook_registry.js';
import type { HookOutput } from './types.js';
import { passOutput, getToolName, getToolInput, getCwd, denyOutput, policyDenyOutput, extractToolResponseField, BODY_FIRST_TOOL_RESPONSE_KEYS, emitRewrite, emitRewriteIfChanged } from './hooks_common.js';
import { recordStat, savedTokensFromBytes } from './stats.js';
import { storeWebOutput, getWebOutput, WEB_OUTPUT_SUBDIR } from './web_cache.js';
import { recordWebFetch, getWebFetchCacheId } from './session.js';
import { blobMtimeMs } from './disk_cache.js';
import { shortFingerprint } from './fingerprint.js';
import { dataDir } from './constants.js';
import { loadConfig, loadConfigOrDefaults, type Config } from './config.js';
import { looksLikeHtml, extractCleanText } from './web_extract.js';
import { findProject } from './project.js';
import { extractErrorMessage } from './util.js';
import { displaySafeText } from './paths.js';
import { scanAndRecord, fenceWithMatches } from './untrusted_fence.js';
import { redactSecrets } from './secret_redact.js';
import { isRewriteWorthwhile, resolveMinNetSavingsBytes } from './tool_filters/base.js';
import { matchesAllowPattern, matchesDenyPattern, metadataEndpointRefusal } from './url_policy.js';

function extractToolResponse(raw: Record<string, unknown>): string {
  const field = extractToolResponseField(raw, BODY_FIRST_TOOL_RESPONSE_KEYS);
  if (field !== '') return field;
  const hermes = hermesResultsBody(raw);
  return hermes !== '' ? hermes : errorOnlyBody(raw);
}

/** The host's error text for a failed fetch that carries no body, `{"error":"..."}`; read as body so it is redacted and fenced. */
function errorOnlyBody(raw: Record<string, unknown>): string {
  const resp = raw['tool_response'];
  if (resp === null || typeof resp !== 'object') return '';
  const error = (resp as Record<string, unknown>)['error'];
  return typeof error === 'string' ? error : '';
}

/** The page text of a Hermes web_extract result, `{"results":[{url,title,content,error}]}`. One entry yields its `content` alone; with none it is named with its error, so the host's title, url and error never pass through unfenced. Several entries are each named: `url - title` above a page's content, or `url - title failed: error` for a page with none, where the error is the host's reason or `no content`. FORMAT-DERIVED from Hermes tools/web_tools.py web_extract_tool and web_tools_truncate.py _trim_results. */
function hermesResultsBody(raw: Record<string, unknown>): string {
  const resp = raw['tool_response'];
  if (resp === null || typeof resp !== 'object') return '';
  const results = (resp as Record<string, unknown>)['results'];
  if (!Array.isArray(results)) return '';
  const entries = results.filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object');
  const parts: string[] = [];
  for (const entry of entries) {
    const content = entry['content'];
    const hasContent = typeof content === 'string' && content !== '';
    const url = typeof entry['url'] === 'string' ? entry['url'] : '';
    const title = typeof entry['title'] === 'string' ? entry['title'] : '';
    const head = [url, title].filter((s) => s !== '').join(' - ') || '(no url)';
    if (hasContent) {
      parts.push(entries.length === 1 ? content : `${head}\n${content}`);
    } else {
      const error = typeof entry['error'] === 'string' && entry['error'] !== '' ? entry['error'] : 'no content';
      parts.push(`${head} failed: ${error}`);
    }
  }
  return parts.join('\n\n');
}

/** Identity check shared by every WebFetch handler below: only a WebFetch call with a valid url is in scope. Deliberately does NOT require a session id -- see {@link resolveWebFetchContext} for the session-scoped variant used by the caching/dedup paths, and postFetchHandler's own comment for why the injection scan must run even without one. */
function resolveWebFetchUrl(event: HookEvent): { toolInput: Record<string, unknown>; url: string } | null {
  const toolName = getToolName(event);
  if (toolName !== 'WebFetch') {
    return null;
  }

  const toolInput = getToolInput(event);
  const url = webFetchCallUrl(toolInput);
  if (url === null) {
    return null;
  }

  return { toolInput, url };
}

/** The string a WebFetch call is keyed by: its `url`, else its `urls` entries joined in order, else the URLs its prompt names (see promptUrls), so a multi-URL call is keyed by its whole set and a different set sharing a first URL is not taken for a repeat. The join is a space, which a URL cannot carry unescaped. */
function webFetchCallUrl(toolInput: Record<string, unknown>): string | null {
  const single = toolInput['url'];
  if (typeof single === 'string' && single !== '') {
    return single;
  }
  const list = toolInput['urls'];
  const entries = Array.isArray(list)
    ? list.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : [];
  if (entries.length > 0) {
    return entries.join(' ');
  }
  const fromPrompt = promptUrls(toolInput);
  return fromPrompt.length > 0 ? fromPrompt.join(' ') : null;
}

const PROMPT_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

const PROMPT_URL_TRAILING = '.,;:!?*\u201d\u2019\u00bb';

const PROMPT_URL_HOST_STOP = /[,;!*]/;

/** The address a sentence names, without the prose around it: cut at the first closing bracket that has no opener before it, cut a host at the first `,;!*` (none is a host character, and the URL parser keeps them in the host so a deny rule or the metadata check would judge `evil.com,`), then drop trailing punctuation. Brackets, commas and stars that sit inside a path stay. */
function trimPromptUrl(match: string): string {
  let end = match.length;
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let i = match.indexOf('//') + 2; i < match.length; i++) {
    const ch = match[i];
    if (ch === '(') round++;
    else if (ch === '[') square++;
    else if (ch === '{') curly++;
    else if (ch === ')' && --round < 0) end = Math.min(end, i);
    else if (ch === ']' && --square < 0) end = Math.min(end, i);
    else if (ch === '}' && --curly < 0) end = Math.min(end, i);
    if (end !== match.length) break;
  }
  let url = match.slice(0, end);
  const authorityStart = url.indexOf('//') + 2;
  const authorityEnd = url.slice(authorityStart).search(/[/?#]/);
  const authority = authorityEnd === -1 ? url.slice(authorityStart) : url.slice(authorityStart, authorityStart + authorityEnd);
  const hostStart = authority.lastIndexOf('@') + 1;
  const stop = authority.slice(hostStart).search(PROMPT_URL_HOST_STOP);
  if (stop !== -1) url = url.slice(0, authorityStart + hostStart + stop);
  while (url.length > 0 && PROMPT_URL_TRAILING.includes(url[url.length - 1] ?? '')) url = url.slice(0, -1);
  return url;
}

/** The URLs a prompt-only WebFetch call names. Gemini CLI's web_fetch takes `prompt` alone and reads up to 20 URLs from that text (gemini-cli 0.74.1, docs/tools/web-fetch.md), and hooks_cli.ts maps the tool to WebFetch, so a call that names no `url` or `urls` is judged on the URLs in its prompt. */
function promptUrls(toolInput: Record<string, unknown>): string[] {
  const prompt = toolInput['prompt'];
  if (typeof prompt !== 'string') {
    return [];
  }
  const trimmed = (prompt.match(PROMPT_URL_RE) ?? []).map(trimPromptUrl).filter((url) => /^https?:\/\/[^/?#]/i.test(url));
  return [...new Set(trimmed)].slice(0, 20);
}

/** Shared prologue for the session-scoped caching/dedup paths (preFetchHandler's recall check, postFetchHandler's storeWebOutput): only a WebFetch call with a valid url AND a session id is in scope -- caching is inherently session-keyed, so a call with no session id has nothing to cache against. Everything else passes through untouched. */
function resolveWebFetchContext(event: HookEvent): { toolInput: Record<string, unknown>; url: string } | null {
  if (!event.sessionId) {
    return null;
  }
  return resolveWebFetchUrl(event);
}

/** The key a WebFetch response is stored and recalled under: its URL plus every argument of the call, sorted by name, so a repeat that differs in any argument (format, offset, page) is a different fetch and key order does not split one. */
function webFetchDedupKey(url: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify([url, Object.keys(toolInput).sort().map((name) => [name, toolInput[name]])]);
}

/** True when the host reported the call failed: an error flag, an HTTP code of 400 or more, a non-empty error string, or Hermes results that all carry an error. Such a result is never cached, so a retry reaches the host again. */
function isErrorFetchResponse(raw: Record<string, unknown>): boolean {
  if (raw['is_error'] === true) return true;
  const resp = raw['tool_response'];
  if (typeof resp !== 'object' || resp === null) return false;
  const r = resp as Record<string, unknown>;
  if (r['is_error'] === true) return true;
  if (typeof r['code'] === 'number' && r['code'] >= 400) return true;
  if (typeof r['error'] === 'string' && r['error'] !== '') return true;
  const results = r['results'];
  return Array.isArray(results) && results.length > 0 && results.every((entry) => {
    const error = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>)['error'] : undefined;
    return typeof error === 'string' && error !== '';
  });
}

/** Whole seconds-to-days text for a recall refusal ("42s ago"); a local helper, since the hook path must not load the CLI-only latency module. */
function ageAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Every URL a WebFetch call will reach: its `url`, then each string in a `urls` array, or when it names neither, the URLs its prompt names (promptUrls). VS Code's fetch_webpage takes `urls[]` and names a single `url` only when it asked for one page (see VSCODE_DERIVED_INPUT in hooks_cli.ts), so a policy that read `url` alone let a call pass on its first page, or unjudged when it named several. */
function webFetchPolicyUrls(event: HookEvent): string[] {
  if (getToolName(event) !== 'WebFetch') return [];
  const toolInput = getToolInput(event);
  const out: string[] = [];
  const single = toolInput['url'];
  if (typeof single === 'string' && single !== '') out.push(single);
  const list = toolInput['urls'];
  if (Array.isArray(list)) {
    for (const entry of list) if (typeof entry === 'string' && entry !== '' && !out.includes(entry)) out.push(entry);
  }
  return out.length > 0 ? out : promptUrls(toolInput);
}

/** The config both fetch handlers run on: the project the hook event names (its `cwd`), else the working directory's, and when that cannot be resolved (a working directory that no longer exists makes `process.cwd()` throw) the user-level config read with the token-goat data directory as the project root, so a user's webfetch deny list and redaction patterns still apply. Throws only when the user config cannot be loaded either; each handler decides what that means for it. */
function loadFetchConfig(event: HookEvent): Config {
  const cwd = getCwd(event);
  try {
    return cwd !== undefined ? loadConfig(findProject(cwd)?.root ?? cwd) : loadConfig();
  } catch {
    return loadConfig(dataDir());
  }
}

export function preFetchHandler(event: HookEvent): HookOutput {
  let config: Config | null = null;
  try {
    // webfetch.allow/webfetch.deny gate every WebFetch call regardless of session id -- unlike the dedup check below, blocking a URL has nothing to do with caching, so it must run even for a harness that sends no session_id (see resolveWebFetchContext's own comment). One refused URL refuses the whole call: the harness fetches the list as one tool call, so there is no way to let the rest through.
    for (const url of webFetchPolicyUrls(event)) {
      // Unconditional, and ahead of the configurable policy: an operator's allow/deny list is about which ordinary hosts they want reached, not about whether the machine's own cloud credentials are reachable through a fetched URL.
      const metadataRefusal = metadataEndpointRefusal(url);
      if (metadataRefusal !== null) {
        return policyDenyOutput(`WebFetch blocked: ${metadataRefusal}.`);
      }
      if (config === null) {
        try {
          config = loadFetchConfig(event);
        } catch (err) {
          // A deny list the hook cannot read is not an empty one: refuse the call and name the failure rather than letting the outer catch pass it.
          return policyDenyOutput(`WebFetch blocked: the token-goat config could not be read, so webfetch.allow and webfetch.deny cannot be applied (${displaySafeText(extractErrorMessage(err))}).`);
        }
      }
      const wfCfg = config.webfetch;
      if (wfCfg.deny.length > 0 && matchesDenyPattern(url, wfCfg.deny)) {
        return policyDenyOutput(`WebFetch blocked: URL matches a configured webfetch.deny pattern.`);
      }
      if (wfCfg.allow.length > 0 && !matchesAllowPattern(url, wfCfg.allow)) {
        return policyDenyOutput(`WebFetch blocked: URL does not match any configured webfetch.allow pattern.`);
      }
    }

    const ctx = resolveWebFetchContext(event);
    if (ctx === null) {
      return passOutput();
    }
    const { toolInput, url } = ctx;

    // Dedup key includes the prompt: WebFetch answers are prompt-specific, so a repeat fetch of the same URL with a different question must not be redirected to a stale answer for the WRONG question. Deriving the cache id directly (a pure function of url+prompt, mirroring cacheIdForUrl in web_cache.ts) instead of going through the session-scoped webFetches map also makes the lookup work across processes/sessions via getWebOutput's disk fallback - the same cross-process approach getWebOutputByUrlFromDisk uses for gdrive.ts.
    const prompt = typeof toolInput['prompt'] === 'string' ? (toolInput['prompt'] as string) : '';
    const cacheId = shortFingerprint(webFetchDedupKey(url, toolInput));
    // Refuse only a repeat this session fetched in the current compaction epoch (the session record is cleared at compaction): an older session's copy in the disk cache is not in this conversation's context. Guard on the content blob (in-memory or on disk), not just the session index, so a pruned or evicted entry never yields a web-output hint that would error - mirrors the curl-GET recall guard in hooks_bash.
    const cached = getWebFetchCacheId(url, prompt) === cacheId ? getWebOutput(cacheId) : null;
    if (cached !== null) {
      const cachedBytes = Buffer.byteLength(cached, 'utf-8');
      if (cachedBytes >= (config ?? loadFetchConfig(event)).hints.web_dedup_min_bytes) {
        recordStat('webfetch:recall', cachedBytes, savedTokensFromBytes(cachedBytes));
        const storedAt = blobMtimeMs(WEB_OUTPUT_SUBDIR, cacheId) ?? Date.now();
        return denyOutput(
          `Already fetched this URL with this prompt in this session, ${ageAgo(Date.now() - storedAt)}; the response is cached. ` +
          'Use `token-goat web-output ' + cacheId + ' --full` to recall it ' +
          '(append `--grep PATTERN` to filter or `--section Heading` for a markdown section) instead of re-fetching.',
        );
      }
    }

    return passOutput();
  } catch {
    return passOutput();
  }
}

export async function postFetchHandler(event: HookEvent): Promise<HookOutput> {
  try {
    // Deliberately resolved WITHOUT requiring a session id (unlike the caching path below): the injection scan's contract per README ("every fetched page is scanned for attack patterns") is unconditional, but relay.ts's sessionId derivation falls back to '' for any harness that doesn't send session_id/sessionId on the wire (see its own comment) -- a call from such a harness must still get scanned, even though it has nothing to cache against.
    const urlCtx = resolveWebFetchUrl(event);
    if (urlCtx === null) {
      return passOutput();
    }
    const { toolInput, url } = urlCtx;

    recordStat('web_fetch');

    const body = extractToolResponse(event.raw);

    // Prompt-injection scan: README's documented contract ("every fetched page is scanned for attack patterns") is unconditional, so this runs ahead of both the session gate and the caching-size gate below rather than being folded into either. A match anywhere in the response wraps the whole response in an untrusted-content fence before it reaches the model; the matched pattern names are written to the stats ledger's `detail` column. `injection.enabled` is the documented one-line opt-out.
    const injectionMatches = body ? scanAndRecord(body) : [];
    // Redact secrets on this same live path, computed here ahead of every early-return guard below -- neither WebFetch's caching store (storeWebOutput redacts its own persisted copy separately) nor this handler redacted what the model actually reads THIS turn, so a fetched page carrying a credential that trips no injection pattern (an API key pasted into a forum answer, a leaked token in an indexed gist) reached the model unredacted. Mirrors hooks_websearch.ts's postWebSearchHandler fix for the same gap.
    const config = loadConfigOrDefaults(() => loadFetchConfig(event));
    const bodyRedacted = body ? redactSecrets(body, config) : { text: body, count: 0 };

    // Everything below this point (dedup cache lookup key reuse aside, the actual store) is inherently session-scoped -- a missing session id has nothing to cache against, but the fence and redaction above must still apply to whatever was scanned.
    if (!event.sessionId) {
      // Unconditional: a fetched page is third-party web content by provenance, so it is fenced whether or not the eight deliberately-narrow patterns matched. It used to pass through unfenced on a clean scan, which meant any payload those patterns miss reached the model unmarked -- the fence's whole job is to survive a miss.
      return emitRewriteIfChanged(body, fenceWithMatches(bodyRedacted.text, injectionMatches), 'fetch');
    }

    // An error result is neither cached nor recorded, so a retry is not refused as a repeat of it.
    if (!body || body.length < 1024 || isErrorFetchResponse(event.raw)) {
      // Unconditional: a fetched page is third-party web content by provenance, so it is fenced whether or not the eight deliberately-narrow patterns matched. It used to pass through unfenced on a clean scan, which meant any payload those patterns miss reached the model unmarked -- the fence's whole job is to survive a miss.
      return emitRewriteIfChanged(body, fenceWithMatches(bodyRedacted.text, injectionMatches), 'fetch');
    }

    // Store under a (url, prompt) dedup key - see preFetchHandler - while keeping the persisted blob's displayed url clean for `token-goat web-history`. Also record it in the session (url-keyed) for the compact-manifest "fetched this session" listing.
    const prompt = typeof toolInput['prompt'] === 'string' ? (toolInput['prompt'] as string) : '';

    // A raw HTML body is the same unshrunk-payload problem image_shrink.ts already solves for images: extract clean text before caching, so a later recall (web-output, or a repeat fetch caught by preFetchHandler's dedup) never re-surfaces raw markup by default. webfetch.compress_bodies/compress_min_bytes already existed as persisted, validated, env-overridable config with zero consumers until now. The uncleaned body is passed through to storeWebOutput below as `rawContent` so it stays recoverable via `web-output --raw` rather than being lost -- a lossy store with no recovery path is the defect this closes, not the cleaning itself.
    let storedBody = body;
    const wfCfg = config.webfetch;
    if (wfCfg.compress_bodies && body.length >= wfCfg.compress_min_bytes && looksLikeHtml(body)) {
      try {
        storedBody = await extractCleanText(body);
      } catch {
        storedBody = body;
      }
    }

    let cacheId: string | null = null;
    try {
      cacheId = storeWebOutput(url, storedBody, webFetchDedupKey(url, toolInput), storedBody !== body ? body : undefined);
      if (cacheId !== null) recordWebFetch(url, prompt, cacheId);
    } catch {
      // The cache is an optimisation and the fence is not: a store that throws (it redacts through loadConfig too) must not send the outer catch's raw page, so the fenced copy below ships with no recall id.
      cacheId = null;
    }

    // storedBody may differ from body (extractCleanText above), so redact it fresh rather than reusing bodyRedacted -- same "redact what is actually about to be shown" reasoning as fencing storedBody rather than the raw body just below.
    const storedRedacted = storedBody === body ? bodyRedacted : redactSecrets(storedBody, config);

    // Fence storedBody (the compressed copy just cached above), not the raw body -- fencing the raw body here would both defeat compress_bodies' token savings and return content that disagrees with what a later `token-goat web-output <id>` recall of the same cache entry would return. Unconditional: a fetched page is third-party web content by provenance, so it is fenced whether or not the eight deliberately-narrow patterns matched. It used to be fenced only on a hit, which meant any payload those patterns miss reached the model unmarked -- the fence's whole job is to survive a miss. The scan result now only decides whether the notice names pattern(s).
    const fencedStored = fenceWithMatches(storedRedacted.text, injectionMatches);

    // Ship the compressed copy already computed and cached above instead of discarding it -- previously storedBody was only ever consumed by the injection-detected branch, so a compressed HTML body's savings never reached the model. Gated on compression having actually happened (storedBody !== body) so an unchanged body is never re-credited, and on the same net-benefit floor bash_compress uses so a rewrite whose savings don't clear the recall notice's own cost isn't credited as compression.
    if (storedBody !== body && cacheId !== null) {
      const noticeFor = (id: string): string => `\n[token-goat: WebFetch body compressed via extractCleanText; use \`token-goat web-output ${id} --raw --full\` to recall it]`
      const notice = noticeFor(cacheId)
      const noticeBytes = Buffer.byteLength(notice, 'utf-8')
      const originalBytes = Buffer.byteLength(body, 'utf-8');
      // Measure the fenced string, which is what actually ships: gating on the unfenced length while emitting the fenced one is the same "gate(x), emit(x+extra)" over-report this branch's notice accounting was already fixed for once.
      const rewrittenBytes = Buffer.byteLength(fencedStored, 'utf-8');
      if (
        isRewriteWorthwhile({
          originalBytes,
          rewrittenBytes,
          noticeBytes,
          minNetSavingsBytes: resolveMinNetSavingsBytes(),
        })
      ) {
        // Credit the delta against what is actually emitted (fenced body + recall notice), not against `rewrittenBytes`. The gate above already prices the notice in, but a hand-written recordStat beside the emit did not, so every compressed fetch over-reported its saving by the notice's own length -- and by any growth the redaction placeholders added on top. `emitRewrite`'s savings parameter measures the emitted string itself, which is the only figure that describes what the model was spared.
        return emitRewrite(fencedStored + notice, 'fetch', { kind: 'webfetch:compress', originalBytes });
      }
    }

    // Reached when the compression rewrite did not fire or did not pay off. The fence is a security action, not a compression one, so it must not inherit the net-benefit floor or the compress_bodies gate above. Nothing was stored, so no recall id exists: the cleaned text would be the only copy and a later `web-output` could never return the page. Ship the redacted, fenced original instead.
    const shipped = storedBody !== body && cacheId === null ? fenceWithMatches(bodyRedacted.text, injectionMatches) : fencedStored;
    return emitRewriteIfChanged(body, shipped, 'fetch');
  } catch {
    return passOutput();
  }
}

registerHook('pre_tool_use', preFetchHandler, { toolName: 'WebFetch' });
registerHook('post_tool_use', postFetchHandler, { toolName: 'WebFetch' });
