/** MCP read-tool caching hooks. post_tool_use: persist a read-only `mcp__*` result into the shared bash-output store. pre_tool_use: when an identical read-only `mcp__*` call was already cached this session, deny it and point at `token-goat bash-output <id>` so the model recalls a slice instead of paying the round trip again. Both handlers register with no toolName filter (MCP tool names are dynamic) and self-gate on {@link isMcpReadOnly} plus a present sessionId, so they are inert for every non-MCP and mutating tool. */

import { registerHook, sessionStateKey, type HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { shrinkPreservedScreenshots } from './browser_screenshot_shrink.js'
import { getToolName, getToolInput, passOutput, denyOutput, extractToolResultText, isMcpErrorResponse, emitRewrite, emitRewriteIfChanged, mcpContentBlocks, isTextualContentBlock, withPreservedBlocks } from './hooks_common.js'
import { isMcpReadOnly, getMcpOutput, markMcpServerWrite, mcpOutputBytes, noteMcpResultHeld, storeMcpOutput } from './mcp_cache.js'
import { PER_FILE_COUNTERFACTUAL_CEILING } from './util.js'
import { loadConfig, loadConfigOrDefaults } from './config.js'
import { compressMcpResult, MCP_COMPRESS_MIN_BYTES } from './mcp_compress.js'
import { redactSecrets } from './secret_redact.js'
import { UNTRUSTED_TOOL_TAG } from './injection_scan.js'
import { scanAndRecord, fenceWithMatches } from './untrusted_fence.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import { isRewriteWorthwhile, resolveMinNetSavingsBytes } from './tool_filters/index.js'
import { clipToDeliveryCap } from './delivery_cap.js'
import { MCP_TOOL_PATTERN } from './mcp_tool_pattern.js'
import { hintTarget } from './hint_target.js'
import { quotedArg } from './hint_suggestion_guard.js'

export const MCP_OVERSIZED_THRESHOLD_BYTES = 25_000

const TOKEN_GOAT_MCP_TOOL_NAMES = new Set([
  'read',
  'symbol',
  'section',
  'outline',
  'skeleton',
  'refs',
  'brief',
  'map',
  'changed',
  'grep',
  'imports',
  'exports',
  'semantic',
  'index_status',
  'handoff_create',
  'handoff_apply',
  'retrieve_text',
])

// token-goat's own MCP output is fenced too, because it can echo untrusted file text.
/** Server names of token-goat's own MCP server, in the `mcp__` and `mcp_` name forms. */
const TOKEN_GOAT_MCP_SERVER_NAMES: readonly string[] = ['token_goat', 'token-goat', 'tg', 'token_goat_mcp', 'token-goat-mcp']

/** True for token-goat's own MCP tools: they skip the pre-call hook and caching, not redaction or fencing. */
export function isTokenGoatMcpTool(toolName: string): boolean {
  const lower = toolName.toLowerCase()
  let rest = lower
  if (rest.startsWith('mcp__')) {
    rest = rest.slice(5)
  } else if (rest.startsWith('mcp_')) {
    return isTokenGoatSingleUnderscoreName(rest.slice(4))
  } else {
    if (lower.startsWith('token_goat_') || lower.startsWith('token-goat-') || lower.startsWith('tg_')) {
      const tool = lower.replace(/^(token_goat_|token-goat-|tg_)/, '')
      return TOKEN_GOAT_MCP_TOOL_NAMES.has(tool)
    }
    return false
  }

  const sepIdx = rest.indexOf('__')
  let server = ''
  let tool = ''
  if (sepIdx !== -1) {
    server = rest.slice(0, sepIdx)
    tool = rest.slice(sepIdx + 2)
  } else {
    const singleIdx = rest.indexOf('_')
    if (singleIdx !== -1) {
      server = rest.slice(0, singleIdx)
      tool = rest.slice(singleIdx + 1)
    }
  }

  return TOKEN_GOAT_MCP_SERVER_NAMES.includes(server) && TOKEN_GOAT_MCP_TOOL_NAMES.has(tool)
}

/** Whether `<server>_<tool>` (after `mcp_`) is token-goat's: the server name may hold an underscore. */
function isTokenGoatSingleUnderscoreName(rest: string): boolean {
  return TOKEN_GOAT_MCP_SERVER_NAMES.some((server) => rest.startsWith(`${server}_`) && TOKEN_GOAT_MCP_TOOL_NAMES.has(rest.slice(server.length + 1)))
}

/** Whether a tool name is under token-goat's own MCP server, whatever the tool: its output is always fenced. */
export function isTokenGoatServerMcpName(toolName: string): boolean {
  const lower = toolName.toLowerCase()
  return TOKEN_GOAT_MCP_SERVER_NAMES.some((server) => lower.startsWith(`mcp_${server}_`))
}

// Defined in hooks_common.ts alongside extractToolResultText, whose output the rule is about, and re-exported here because this module was its only caller for a while.
export { isMcpErrorResponse } from './hooks_common.js'

function preMcpHandler(event: HookEvent): HookOutput {
  const toolName = getToolName(event)
  if (!toolName || !event.sessionId || isTokenGoatMcpTool(toolName)) return passOutput()
  const toolInput = getToolInput(event)
  if (!isMcpReadOnly(toolName, toolInput)) {
    // A write that times out or fails never reaches the post hook yet may have landed, so it is marked before it runs; the post hook marks again.
    if (toolName.startsWith('mcp__')) markMcpServerWrite(event.sessionId, toolName)
    return passOutput()
  }
  const ttlMs = loadConfig().hints.mcp_dedup_ttl_secs * 1000
  const id = getMcpOutput(sessionStateKey(event), toolName, toolInput, ttlMs, event.sessionId)
  if (!id) return passOutput()
  // The denied call never runs, so its result never reaches the model a second time. Credit that blocked re-arrival the way preSkillHandler credits a blocked skill re-load: the cached entry's stored (redacted) size, capped at PER_FILE_COUNTERFACTUAL_CEILING because the counterfactual being priced is a response that would itself have been truncated. The full raw result is the right counterfactual here specifically because postMcpHandler returns early on a cache hit (see its getMcpOutput guard), so the allowed second call would have shipped the result uncompressed. No sibling stat double-counts these bytes: mcp:compress only ever fires on a call that actually ran, which this deny prevents.
  const denyCredit = Math.min(mcpOutputBytes(id), PER_FILE_COUNTERFACTUAL_CEILING)
  recordStat('mcp:recall', denyCredit, savedTokensFromBytes(denyCredit))
  return denyOutput(
    'Identical read-only MCP call already cached this session. Use `token-goat bash-output ' +
      id +
      ' --full` to recall the result (swap `--full` for `--grep PATTERN`, `--tail N`, or `--head N` to slice) instead of repeating the call.',
  )
}

/** Store a result for recall and note that the session holds one, which is what lets a later edit end it (see markMcpSessionEdit). */
function storeHeldMcpOutput(event: HookEvent, toolName: string, toolInput: Record<string, unknown>, resultText: string, holdsPicture: boolean): string | null {
  const id = storeMcpOutput(sessionStateKey(event), toolName, toolInput, resultText, true, !holdsPicture)
  if (id !== null && event.sessionId) noteMcpResultHeld(event.sessionId)
  return id
}

async function postMcpHandler(event: HookEvent): Promise<HookOutput> {
  const toolName = getToolName(event)
  if (!toolName || !(toolName.startsWith('mcp__') || isTokenGoatServerMcpName(toolName) || isTokenGoatMcpTool(toolName))) return passOutput()
  const toolInput = getToolInput(event)
  // A call that is not read-only, even one that failed or answered nothing, may have changed what the server's stored results described.
  if (event.sessionId && toolName.startsWith('mcp__') && !isTokenGoatMcpTool(toolName) && !isMcpReadOnly(toolName, toolInput)) markMcpServerWrite(event.sessionId, toolName)
  const resultText = extractToolResultText(event.raw)
  if (!resultText) return passOutput()
  // An MCP result is a remote server's output: the least trusted text in the pipeline, and the one surface a page-only injection scan never covered. Scanned before every early return below, because each of those returns was a way for the same hostile text to reach the model unmarked: an in-band error response carries text just as a success does, a harness that omits the session id still shows the model the result, and the read-only dedup return fires on the SECOND of two identical calls -- whose result a hostile or time-varying server is free to make different from the first. Caching is what those guards exist to gate; the fence is not.
  const injectionMatches = scanAndRecord(resultText)
  // Redact secrets on this same live path, computed once here ahead of every early-return guard below -- an MCP result carrying a bare credential (an API key in an env-dump tool's output, a PAT sitting in a commit message) trips no injection pattern at all, so gating redaction on injectionMatches (as fenced() alone used to) would leave every non-fenced return -- no session id, an in-band MCP error, a dedup cache hit, and the terminal "compression did not fire or did not pay off" return below -- shipping it unredacted. Mirrors postWebSearchHandler's and postFetchHandler's fix for the same gap. Read once for this handler; falls back to the defaults so a config that cannot be loaded still gets the redaction and fence below.
  const config = loadConfigOrDefaults(loadConfig)
  const redactedResult = redactSecrets(resultText, config)
  // Every block whose payload no string can stand in for. The rewrite below replaces the tool result with one fenced text block, which represents each textual block completely (see isTextualContentBlock) but would drop an image, an audio clip or a blob resource outright -- measured: a mixed text+image MCP result came back as a bare string with its 220 KB picture simply gone. Computed once here, beside the text every branch shares, so a branch added later inherits it rather than forgetting it.
  const preserved = (mcpContentBlocks(event.raw) ?? []).filter((b) => !isTextualContentBlock(b))
  const preserve = (output: HookOutput): HookOutput => withPreservedBlocks(output, preserved)
  const fenced = (): HookOutput =>
    preserve(
      emitRewriteIfChanged(
        resultText,
        fenceWithMatches(redactedResult.text, injectionMatches, UNTRUSTED_TOOL_TAG),
        'mcp',
      ),
    )
  // Unconditional: an MCP result is a remote server's output by provenance, so it is fenced whether or not the eight deliberately-narrow patterns matched. It used to pass through unfenced on a clean scan, which meant any payload those patterns miss reached the model unmarked -- the fence's whole job is to survive a miss. The scan result now only decides whether the notice names pattern(s).
  const passOrFence = (): HookOutput => fenced()

  // token-goat's own tools skip the session cache, dedup and compression; redaction and fencing still apply.
  if (!event.sessionId || isTokenGoatMcpTool(toolName)) return passOrFence()
  // An in-band MCP error is a valid response, not a cacheable one - never let a transient or now-resolved failure block every later identical retry.
  if (isMcpErrorResponse(event.raw)) return passOrFence()
  const readOnly = isMcpReadOnly(toolName, toolInput)
  // Caching/dedup remains strictly read-only-gated: a mutating or non-idempotent call (e.g. a browser-automation `take_snapshot`, which trips MUTATING_VERBS_RE's `snapshot` token even though its result is compressible) must never be served back to a later identical pre_tool_use call, since its output can legitimately differ call to call.
  let id: string | null = null
  if (readOnly) {
    const ttlMs = config.hints.mcp_dedup_ttl_secs * 1000
    // Idempotent: a re-fired post for an already-cached, still-fresh call writes nothing.
    if (getMcpOutput(sessionStateKey(event), toolName, toolInput, ttlMs, event.sessionId)) return passOrFence()
    id = storeHeldMcpOutput(event, toolName, toolInput, resultText, preserved.length > 0)
  }
  // Deterministic structural compression (see mcp_compress.ts and mcp_compress_packs.ts) is gated on compressibility, not on cache-eligibility: it used to require id !== null (i.e. the call was already read-only-cached), which silently excluded every non-idempotent tool a compression pack was written for -- e.g. chrome-devtools-mcp's take_snapshot, which trips MUTATING_VERBS_RE's `snapshot` token, never reached mcp_compress_packs.ts's dedicated browser-snapshot pack in production even though that pack exists specifically for it. Size-gated so small results are never touched, and opt-out (not opt-in) via TOKEN_GOAT_MCP_COMPRESS=0 to match TOKEN_GOAT_BASH_COMPRESS's existing convention elsewhere in this codebase. Per-server packs run first (GitHub, browser-automation): a schema-aware pack strips known boilerplate before handing the result to the same generic table-ifying pass. When no pack matches or pays off, the generic pass runs on the untransformed text exactly as before the packs existed.
  if (resultText.length >= MCP_COMPRESS_MIN_BYTES && process.env['TOKEN_GOAT_MCP_COMPRESS'] !== '0') {
    // Compress the already-redacted text (redactedResult, computed above before every early return), not raw resultText. mcp_compress_packs.ts's truncateSnapshotLine (and any other per-field truncation inside a pack or the generic compressor) can cut a credential mid-value; if that truncation runs on raw text before redaction, the surviving fragment can fall under a pattern's minimum-length floor and ship raw on this live, model-visible rewrite -- the same mechanism as the confirmed mcpInputPreview/tool_filters bugs. Feeding compression the pre-redacted text means every truncation point inside it only ever cuts placeholder text. The packs load here, only for a result over the compression size floor.
    const compressed = (await import('./mcp_compress_packs.js')).compressMcpResultWithPacks(toolName, redactedResult.text) ?? compressMcpResult(redactedResult.text)
    if (compressed !== null) {
      // A mutating/non-idempotent call was never cached above (readOnly is false), but the "full via mcp-output <id>" label still needs somewhere to resolve, so store it now purely for recall -- this never feeds preMcpHandler's dedup check, which independently re-gates on isMcpReadOnly.
      if (id === null) id = storeHeldMcpOutput(event, toolName, toolInput, resultText, preserved.length > 0)
      if (id !== null) {
        // Defense-in-depth re-pass, normally a no-op now that compression consumes already-redacted text above: neither mcp_compress.ts nor mcp_compress_packs.ts run their own redaction, so this still catches any redaction-shaped text a pack's own transform might introduce.
        const redactedBody = redactSecrets(compressed, config).text
        const notice = `[token-goat: compressed, full via mcp-output ${id}]\n`
        // Net-benefit gate (shared with bash_runner's filter pipeline, see tool_filters/base.ts::isRewriteWorthwhile): a rewrite that barely beats the original after paying for its own notice destabilises bytes that could otherwise be served from the provider's cached prefix for no real gain -- below the floor, ship resultText untouched instead.
        const originalBytes = Buffer.byteLength(resultText, 'utf-8')
        const worthwhile = isRewriteWorthwhile({
          originalBytes,
          rewrittenBytes: Buffer.byteLength(redactedBody, 'utf-8'),
          noticeBytes: Buffer.byteLength(notice, 'utf-8'),
          minNetSavingsBytes: resolveMinNetSavingsBytes(),
        })
        if (worthwhile) {
          // If the compressed output is still oversized for the harness, clip the preview to avoid tool spill to content.json
          const bodyBytes = Buffer.byteLength(redactedBody, 'utf-8')
          let finalBody = redactedBody
          if (bodyBytes >= MCP_OVERSIZED_THRESHOLD_BYTES) {
            const preview = clipToDeliveryCap(redactedBody, Buffer.byteLength(notice, 'utf-8') + 500)
            finalBody = preview.text + (preview.clipped ? '\n\n...[preview truncated by token-goat; use mcp-output above to query full payload]...' : '')
          }
          // MCP compression shipped for releases without recording anything, so the whole mechanism was invisible in `token-goat stats` even though the `mcp:` prefix was already registered in KIND_TO_SOURCE. Credited through emitRewrite's savings parameter rather than a hand-written recordStat beside the emit, because that parameter measures the emitted string itself -- notice, fence and redaction placeholders included -- which is the only figure that describes what the model was actually spared. A recordStat here would have to re-derive that per branch and would drift the moment either branch changed, which is exactly how the WebFetch over-report happened. Fenced on the same unconditional provenance rule as passOrFence above: a compressed result is still the remote server's text, and a clean scan is not evidence it is safe.
          return preserve(
            emitRewrite(
              `${notice}${fenceWithMatches(finalBody, injectionMatches, UNTRUSTED_TOOL_TAG)}`,
              'mcp',
              { kind: 'mcp:compress', originalBytes },
            ),
          )
        }
      }
    }
  }
  // Reached when compression did not fire or did not pay off. Oversized MCP result recovery: when a raw result is >= MCP_OVERSIZED_THRESHOLD_BYTES, Claude Code's internal harness will spill it to disk (e.g. content.json) and recommend reading it with read_file, bypassing surgical read discipline. Intercept by storing the full raw payload in the cache and returning a recovery notice with exact mcp-output query commands plus a clipped preview.
  const rawBytes = Buffer.byteLength(resultText, 'utf-8')
  if (rawBytes >= MCP_OVERSIZED_THRESHOLD_BYTES && process.env['TOKEN_GOAT_MCP_COMPRESS'] !== '0') {
    if (id === null) id = storeHeldMcpOutput(event, toolName, toolInput, resultText, preserved.length > 0)
    if (id !== null) {
      // A heading the payload really carries, double-quoted as hint_target.ts vetted it; this rewrite never passes the relay's suggestion guard, so the vetting is the only check it gets.
      const heading = hintTarget('', 'section', { content: redactedResult.text })
      const notice =
        `[token-goat: oversized MCP result (${rawBytes} bytes) cached as ${id}]\n` +
        `The full payload was cached to prevent harness context spill. Slicing commands:\n` +
        `  token-goat mcp-output ${id} --json-query '<path>' (e.g. 'issues[*].key', 'values[*].id')\n` +
        `  token-goat mcp-output ${id} --section ${heading.real ? quotedArg(heading.name) : "'<heading>'"}\n` +
        `  token-goat mcp-output ${id} --grep '<regex>' --max-matches 20\n` +
        `  token-goat mcp-output ${id} --head 50\n\n`
      const preview = clipToDeliveryCap(redactedResult.text, Buffer.byteLength(notice, 'utf-8') + 500)
      const previewBody = preview.text + (preview.clipped ? '\n\n...[preview truncated by token-goat; use mcp-output above to query full payload]...' : '')
      return preserve(
        emitRewrite(
          `${notice}${fenceWithMatches(previewBody, injectionMatches, UNTRUSTED_TOOL_TAG)}`,
          'mcp',
          { kind: 'mcp:oversized', originalBytes: rawBytes },
        ),
      )
    }
  }

  // The fence is a security action, not a compression one, so it must not inherit the size floor, the opt-out env var, or the net-benefit gate above -- a short hostile result is exactly the case those would drop.
  return passOrFence()
}

// The pre handler takes `mcp__` names; the post handler also takes token-goat's `mcp_<server>_` names.
const POST_MCP_TOOL_PATTERN = [MCP_TOOL_PATTERN, ...TOKEN_GOAT_MCP_SERVER_NAMES.map((server) => `^mcp_${server}_`)].join('|')
registerHook('pre_tool_use', preMcpHandler, { toolPattern: MCP_TOOL_PATTERN })
// A result with text beside its screenshot is answered here, so the screenshot hook registered after this one never sees it; the picture is shrunk on this answer instead.
async function postMcpWithScreenshots(event: HookEvent): Promise<HookOutput> {
  return shrinkPreservedScreenshots(event, await postMcpHandler(event))
}
registerHook('post_tool_use', postMcpWithScreenshots, { toolPattern: POST_MCP_TOOL_PATTERN })
