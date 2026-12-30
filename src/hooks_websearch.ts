/** WebSearch caching/dedup hooks. post_tool_use: persist every WebSearch result into the shared MCP/bash-output store via {@link storeMcpOutput} (same mechanism `hooks_mcp.ts` uses for `mcp__*` calls), so results show up in `token-goat recall`/`mcp-history` and are retrievable via `token-goat mcp-output <id>` / `token-goat bash-output <id>`. pre_tool_use: when a same-or-near-identical query already ran this session (within the dedup TTL), deny the repeat and point at the cached result -- mirrors `hooks_grep.ts`'s dedup-deny shape, but keyed through the MCP cache (`getMcpOutput`) instead of the grep-specific session ledger. Deliberately no size floor on what gets cached (unlike hooks_agent_spawn.ts's AGENT_RESULT_CACHE_MIN_BYTES, which exists to keep typical small subagent reports out of the cache entirely): WebSearch results are usually small, and the whole point of this handler is dedup, so even a short result is worth pointing a repeat query at instead of re-running the search. The only size gate is `storeMcpOutput`'s own MCP_MAX_CACHE_BYTES ceiling and the empty-body guard shared with every other cache path in this codebase. */

import type { HookEvent } from './hook_registry.js'
import { registerHook, sessionStateKey } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { passOutput, denyOutput, getToolName, getToolInput, extractToolResultText, isMcpErrorResponse, emitRewriteIfChanged } from './hooks_common.js'
import { storeMcpOutput, getMcpOutput } from './mcp_cache.js'
import { loadConfig, loadConfigOrDefaults } from './config.js'
import { recordStat } from './stats.js'
import { scanAndRecord, fenceWithMatches } from './untrusted_fence.js'
import { redactSecrets } from './secret_redact.js'

/** Collapse whitespace and case so "React hooks" and "  react   HOOKS  " dedup as the same query, mirroring grepSignature's normalization intent in hooks_grep.ts. */
function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Canonical, order-stable input to hash/store this WebSearch call under. Keyed on the normalized query plus every other argument (sorted by key, domain lists sorted too), since each can change what results come back, never on the raw `query` string, so near-identical repeats collapse to one cache entry the same way `grepSignature` does for Grep. Returns `null` when there is no usable query to key on. */
function webSearchSignatureInput(toolInput: Record<string, unknown>): Record<string, unknown> | null {
  const query = toolInput['query']
  if (typeof query !== 'string' || query.trim() === '') return null
  const canonical: Record<string, unknown> = { query: normalizeQuery(query) }
  // Every other argument can change what comes back (result count, search type), so each is part of the identity, keys sorted. Domain lists are order-insensitive; an undefined value counts as absent.
  for (const key of Object.keys(toolInput).sort()) {
    if (key === 'query') continue
    const value = toolInput[key]
    if (value === undefined) continue
    if (key === 'allowed_domains' || key === 'blocked_domains') {
      if (Array.isArray(value) && value.length > 0) canonical[key] = [...value].sort()
      continue
    }
    canonical[key] = value
  }
  return canonical
}

export function preWebSearchDedupHandler(event: HookEvent): HookOutput {
  try {
    if (getToolName(event) !== 'WebSearch' || !event.sessionId) return passOutput()
    const signature = webSearchSignatureInput(getToolInput(event))
    if (signature === null) return passOutput()
    const ttlMs = loadConfig().hints.mcp_dedup_ttl_secs * 1000
    const id = getMcpOutput(sessionStateKey(event), 'WebSearch', signature, ttlMs, event.sessionId)
    if (!id) return passOutput()
    recordStat('websearch_dedup_hint', 0, 0)
    return denyOutput(
      'An identical (or near-identical) WebSearch already ran this session and is cached. ' +
        'Use `token-goat bash-output ' + id + ' --full` to recall it ' +
        '(swap `--full` for `--grep PATTERN`, `--tail N`, or `--head N` to slice) instead of repeating the search.',
    )
  } catch {
    return passOutput()
  }
}

const WEB_SEARCH_ERROR_PREFIX = 'Web search error:'

/** True when Claude Code's WebSearch reported a failure as an ordinary result, which carries no `isError`: its `results` hold no object (a hit list) and one string that starts with `Web search error:` (Claude Code 2.1.45 bundle), or the response carries a non-empty `error`. Such a result must not be stored, or the repeat of the failed search is refused. */
function isWebSearchFailure(raw: Record<string, unknown>): boolean {
  const tr = raw['tool_response']
  if (!tr || typeof tr !== 'object') return false
  const response = tr as Record<string, unknown>
  const error = response['error']
  if ((typeof error === 'string' && error.trim() !== '') || (error !== null && typeof error === 'object' && Object.keys(error).length > 0)) return true
  const results = response['results']
  if (!Array.isArray(results) || results.some((entry) => entry !== null && typeof entry === 'object')) return false
  return results.some((entry) => typeof entry === 'string' && entry.startsWith(WEB_SEARCH_ERROR_PREFIX))
}

export function postWebSearchHandler(event: HookEvent): HookOutput {
  try {
    if (getToolName(event) !== 'WebSearch') return passOutput()
    const resultText = extractToolResultText(event.raw)
    if (!resultText) return passOutput()
    // A WebSearch result is third-party web content, exactly as untrusted as a WebFetch result -- fenced with the same UNTRUSTED_WEB_TAG for consistency with hooks_fetch.ts's postFetchHandler. Scanned and the fence decision computed before every guard below that can return early with this text already extracted, per CLAUDE.arch.md's Security Boundaries: a guard that exists to save cache work (an in-band error, a missing session id, an unkeyable query) must never double as a way around the injection scan.
    const injectionMatches = scanAndRecord(resultText)
    // Redact secrets on the same live path the fence above protects, computed here at the same point ahead of every early-return guard below rather than folded into any one of them -- a large WebSearch result can carry a credential (an API key pasted into a forum answer, a leaked token in an indexed gist) that trips no injection pattern at all, so gating redaction on injectionMatches would leave it unredacted. redactSecrets() is pure/synchronous and its own doc comment says it does not swallow a regex-engine failure itself, so it relies on this handler's outer try/catch the same way hooks_mcp.ts's postMcpHandler calls it unwrapped too.
    const redacted = redactSecrets(resultText, loadConfigOrDefaults(loadConfig))
    // Unconditional: a WebSearch result is third-party web content by provenance, so it is fenced whether or not the eight deliberately-narrow patterns matched. It used to pass through unfenced on a clean scan, which meant any payload those patterns miss reached the model unmarked -- the fence's whole job is to survive a miss. The scan result now only decides whether the notice names pattern(s).
    const passOrFence = (): HookOutput =>
      emitRewriteIfChanged(resultText, fenceWithMatches(redacted.text, injectionMatches), 'websearch')

    if (!event.sessionId) return passOrFence()
    const signature = webSearchSignatureInput(getToolInput(event))
    if (signature === null) return passOrFence()
    // An in-band error is a valid response, not a cacheable one. This cache is the one the pre-hook above denies against, so caching a failed search meant the next identical search was blocked and the model was pointed at the error message instead of being allowed to retry -- for the whole dedup window. Exactly the reasoning already written down in hooks_mcp.ts's isMcpErrorResponse, which WebSearch writes past into the same store.
    if (isMcpErrorResponse(event.raw) || isWebSearchFailure(event.raw)) return passOrFence()
    storeMcpOutput(sessionStateKey(event), 'WebSearch', signature, resultText)
    return passOrFence()
  } catch {
    return passOutput()
  }
}

registerHook('pre_tool_use', preWebSearchDedupHandler, { toolName: 'WebSearch' })
registerHook('post_tool_use', postWebSearchHandler, { toolName: 'WebSearch' })
