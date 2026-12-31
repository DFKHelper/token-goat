/** MCP tool result cache — dedup repeated read-only MCP calls across hook processes. Read-only `mcp__*` tool results are persisted into the shared bash-output blob store (`~/.token-goat/bash_outputs/<id>.json`) so a result captured by the post_tool_use hook process can be recalled — by a later pre_tool_use process firing on an identical call, and by the session-less `token-goat bash-output <id>` CLI. Reusing that proven cross-process store (rather than a parallel MCP-specific one) keeps recall on a single working path and adds no new CLI surface. The previous in-memory-only implementation could never hit across the fresh-process-per-hook boundary. */

import { shortFingerprint } from './fingerprint.js'
import { RECORD_STRUCTURAL, storeBlob } from './disk_cache.js'
import { BASH_OUTPUT_SUBDIR, MCP_WRITE_MARKER_COMMAND, bashPointerId, getBashOutput, type BashOutputEntry } from './bash_output_cache.js'
import { indexRecallEntry } from './recall_index.js'
import { redactSecrets, redactSerializedJson } from './secret_redact.js'

/** Results larger than this are not cached (recall then degrades to a re-fetch). */
export const MCP_MAX_CACHE_BYTES = 2 * 1024 * 1024

// Allowlist, not a blocklist: any method that doesn't match a known-safe read verb defaults to NOT read-only, since a blocklist of mutating verbs (e.g. `finalize_plan`, `approve`, `cancel`, `deploy`, `toggle`, `pin`, `grant`, `sync`, `commit`, `apply`, `trigger`) can never be exhaustive, so an unclassified/unknown method must fail safe as mutating rather than silently being cached/deduped.
const READ_VERBS_RE =
  /^resolve-library-id$|(?:^|_)(?:get|list|search|read|view|fetch|describe|export|download|find|show|query|resolve|context)(?=_|$)/i

// Second guard layer, not a return to blocklist-only: a compound method name can carry a read-verb token (matching READ_VERBS_RE above) alongside a mutating-verb token, e.g. `get_or_create`, `search_and_update`, `view_and_delete` -- READ_VERBS_RE alone only checks that ONE token is a read verb, not that every token is read-safe, so those three would otherwise be misclassified as read-only. A method is only read-only when it matches the read-verb allowlist AND contains none of these mutating-verb tokens. `request` and `run` are anchored to the START of the method only (not any underscore token), same as the old blocklist: a leading `request_*` (e.g. `request_copilot_review`) or `run_*` (e.g. `run_workflow`, a dispatch/trigger call) is a mutating verb, but both also show up as a trailing noun in genuinely read-only names -- `request` in `get_network_request` / `get_console_message`'s siblings, and `run` in GitHub Actions' `get_workflow_run` / `get_workflow_run_logs` / `get_workflow_run_usage` / `list_workflow_run_artifacts` (an execution-instance noun, not the verb "to run") -- so matching either as a normal mid/trailing token would misclassify those real, commonly-called read-only tools as mutating and permanently block their caching/dedup.
const MUTATING_VERBS_RE =
  /^resolve(?=_(?:review|thread|comment|conversation|discussion|alert|issue|incident)(?:_|$))|^(?:request|run)(?=_|$)|(?:^|_)(?:create|update|delete|send|write|push|post|remove|label|unlabel|merge|modify|draft|fork|reply|move|rename|set|add|execute|close|copy|upload|insert|revoke|reset|archive|restore|annotate|register|unregister|star|unstar|like|unlike|vote|block|unblock|invite|kick|ban|click|fill|press|type|navigate|evaluate|drag|hover|handle|snapshot|wait|emulate|new|select|resize|audit|apply|commit|grant|deploy|toggle|pin|trigger|finalize|approve|cancel|sync|mark|replace|edit|save|start|stop|switch|use|change|clear|enable|disable|install|assign|patch|put|clone|submit|reject|import|retry|publish)(?=_|$)/i

/** Input keys that make an otherwise read-verb MCP call state-changing regardless of tool name, e.g. `createIfEmpty` on `tabs_context_mcp`, `clear` on the claude-in-chrome console/network readers, or `save_to_disk` on a screenshot call. Anthropic's own permission system already treats these flags as mutating (code.claude.com/docs/en/chrome), so the cache must never dedup/serve a stale result for a call carrying one truthy. */
const STATE_CHANGING_INPUT_KEYS = ['createIfEmpty', 'clear', 'save_to_disk']

// Input keys that carry a statement text, and keys that carry a verb. A name like `mysql_query` or `kubectl_context` reads as a read, yet one call can write, so the input is judged too. Whole words, no nested repetition. A plain search text that merely holds a word such as "update" is judged a write as well: that loses only a saving, while the other direction refuses a real write.
const STATEMENT_INPUT_KEYS = new Set(['sql', 'query', 'statement', 'statements', 'cypher', 'gql', 'graphql', 'mutation'])
const VERB_INPUT_KEYS = new Set(['operation', 'action', 'method', 'command', 'mode'])
const WRITING_WORD_RE = /\b(?:insert|update|delete|drop|create|alter|truncate|replace|merge|upsert|grant|revoke|set|call|exec|execute|copy|vacuum|detach|remove|mutation|subscription)\b/i
const READING_START_RE = /^\s*(?:get|list|show|view|describe|read|search|find|select|query|status|info|check|inspect|current|fetch|explain|ls|cat|head|tail|stat|version|help|whoami)(?![a-z0-9])/i

/** Whether the input of a call carries a statement that writes, or a verb that does not read. A present key of another shape (object, number) is unknown and counts as a write. */
function inputWrites(toolInput: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(toolInput)) {
    const lower = key.toLowerCase()
    const isStatement = STATEMENT_INPUT_KEYS.has(lower)
    if (!isStatement && !VERB_INPUT_KEYS.has(lower)) continue
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string') {
      if (isStatement && typeof value === 'object') continue
      return true
    }
    if (isStatement ? WRITING_WORD_RE.test(value) : !READING_START_RE.test(value)) return true
  }
  return false
}

/** Return true when *toolName* is a read-only MCP tool safe to cache. Only `mcp__`-prefixed tools are considered; the trailing method segment is matched against an ALLOWLIST of known-safe read verbs, so any mutating or unrecognized verb fails safe as NOT read-only (never deduped) instead of requiring every mutating verb to be enumerated up front. *toolInput* is also inspected: a truthy `STATE_CHANGING_INPUT_KEYS` flag overrides the name-based verdict, since it makes the specific call mutate state even though the tool name itself reads as read-only. */
export function isMcpReadOnly(toolName: string, toolInput: Record<string, unknown>): boolean {
  if (!toolName.startsWith('mcp__')) {
    return false
  }
  const parts = toolName.split('__')
  const method = parts.pop() || ''
  // A browser server's page readers show a live page, which changes between calls with no call to this server in between, so their results are never stored; its listings and console readers stay cacheable.
  if (parts.length > 1 && /chrome|playwright|puppeteer|browser|selenium|devtools/i.test(parts[1] ?? '') && /^(?:read_page|get_page_text|get_page_content|get_page_html|get_text|get_html|get_dom|find|extract_\w+)$/i.test(method)) return false
  // Screenshots are not idempotent: page content can change between calls, so they must never be cached/dedup'd.
  if (/screenshot/i.test(method)) return false
  // Kebab and camel case names are split into parts for the writing-verb test only, so `markAllRead` and `mark-all-read` are writes while the read allowlist stays as strict as before.
  const splitName = method.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_')
  if (READ_VERBS_RE.test(method) && !MUTATING_VERBS_RE.test(method) && !MUTATING_VERBS_RE.test(splitName)) {
    return !STATE_CHANGING_INPUT_KEYS.some((key) => toolInput[key]) && !inputWrites(toolInput)
  }
  return false
}

/** Return a 16-char hex hash for the (toolName, toolInput) pair. Input dict is JSON-serialized with sorted keys for stability. */
export function mcpHash(toolName: string, toolInput: Record<string, unknown>): string {
  const sortedInput: Record<string, unknown> = {}
  for (const key of Object.keys(toolInput).sort()) {
    sortedInput[key] = toolInput[key]
  }
  const canonical = JSON.stringify({ tool: toolName, input: sortedInput })
  return shortFingerprint(canonical)
}

/** Deterministic, fixed-length, session-scoped recall id for an MCP call. Fingerprinting `${sessionId}\x00${hash}` keeps the id collision-resistant and within the blob-store's 64-char id budget regardless of sessionId length, and scopes the cache per session so two sessions issuing the same call do not cross-pollinate. */
export function mcpOutputId(sessionId: string, hash: string): string {
  return `mcp_${shortFingerprint(`${sessionId}\x00${hash}`)}`
}

/** Short readable label stored as the blob's `command` for `bash-history`. Redacts BEFORE truncating: a secret in `toolInput` can straddle the 120-char cut, and slicing first can drop enough of a matched pattern's body below its minimum-length floor that redactSecrets() no longer recognizes what remains, letting a raw fragment survive. Redacting the full JSON first means only placeholder text (`[REDACTED:...]`) is ever cut, never secret bytes. */
function mcpInputPreview(toolInput: Record<string, unknown>): string {
  try {
    return redactSerializedJson(JSON.stringify(toolInput)).text.slice(0, 120)
  } catch {
    return ''
  }
}

/** Persist a read-only MCP *resultText* into the shared bash-output store and return its recall id, or null when the result is empty, the inputs are unusable, or the result exceeds {@link MCP_MAX_CACHE_BYTES}. */
export function storeMcpOutput(
  sessionId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  resultText: string,
  offered = false,
  repeatable = true,
): string | null {
  if (!sessionId || !resultText) return null
  const rawSizeBytes = Buffer.byteLength(resultText, 'utf-8')
  if (rawSizeBytes > MCP_MAX_CACHE_BYTES) return null
  // Redact once and reuse everywhere -- storeBlob() applies its own defense-in-depth redaction pass to the JSON it writes to disk, but the recall index write below bypassed that pass entirely (indexed raw resultText), leaking secrets into `token-goat recall`/FTS search. Redacting here keeps disk, in-memory, and the recall index all consistent with the same sanitized text.
  const redactedOutput = redactSecrets(resultText).text
  // An id the caller hands to the model must keep naming this text: with `offered` the stored text is part of the id, so a later answer to the same call gets its own id instead of overwriting this one.
  const callKey = mcpOutputId(sessionId, mcpHash(toolName, toolInput))
  const id = offered ? mcpOutputId(sessionId, mcpHash(toolName, { input: toolInput, output: shortFingerprint(redactedOutput) })) : callKey
  const rawLabel = `mcp:${toolName} ${mcpInputPreview(toolInput)}`.trim()
  // The label itself is built from toolInput (mcpInputPreview), which can carry a secret an agent passed as a call argument (an API key, a token) just as readily as the result text can -- redact it too, mirroring the output redaction above, so entry.command (in-memory and the recall index's label/content) never surfaces one either.
  const label = redactSecrets(rawLabel).text
  const entry: BashOutputEntry = {
    id,
    command: label,
    output: redactedOutput,
    exitCode: 0,
    storedAt: Date.now(),
    // Sized off the redacted output, not the raw pre-redaction resultText (rawSizeBytes is only the cache-eligibility gate above) -- mirrors bash_output_cache.ts's storeBashOutput, whose sizeBytes is likewise computed from redactedOutput. Sizing off the raw text here left mcp-audit's per-call token estimate and `mcp-history`'s byte column reporting a stale byte count for any entry a secret was actually stripped from, out of sync with the stored/served (redacted, shorter) output.
    sizeBytes: Buffer.byteLength(redactedOutput, 'utf-8'),
  }
  if (!storeBlob(BASH_OUTPUT_SUBDIR, id, entry, { structural: RECORD_STRUCTURAL })) return null
  // A read-only repeat check knows only the call, so the call's own key becomes a few-byte pointer at the newest answer, as storeBashOutputSync leaves at the command hash. A result that held a picture is stored for recall only: the text copy lacks the picture, so a repeat of the call must not be refused on its strength. The pointer uses the bash pointer name and skips the output prune: it counts against the pointer budget.
  if (repeatable && id !== callKey && isMcpReadOnly(toolName, toolInput)) storeBlob(BASH_OUTPUT_SUBDIR, bashPointerId(callKey), { latestId: id }, { skipPrune: true, structural: RECORD_STRUCTURAL })
  // Keep the cross-cache recall index (`token-goat recall`) current -- see recall_index.ts.
  indexRecallEntry('mcp', id, label, `${label}\n${redactedOutput}`, entry.storedAt)
  return id
}

/** Return the recall id for a previously-stored identical MCP call, or null on a miss. Resolves through the shared bash-output store, so a value cached by an earlier hook process is found. */
/** Stored byte size of a cached MCP result, or 0 when the blob is gone. Reads `sizeBytes`, which storeMcpOutput computes from the REDACTED output, so this is exactly the payload a recall would serve rather than the raw pre-redaction text. Exists so preMcpHandler's dedup deny can price the re-arrival it blocked; getBashOutput memoizes by id, so calling it again right after getMcpOutput costs no second disk read. */
export function mcpOutputBytes(id: string): number {
  return getBashOutput(id)?.sizeBytes ?? 0
}

export function getMcpOutput(
  sessionId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  ttlMs = Number.POSITIVE_INFINITY,
  markerSessionId = sessionId,
): string | null {
  if (!sessionId) return null
  const id = mcpOutputId(sessionId, mcpHash(toolName, toolInput))
  const entry = getBashOutput(id)
  if (!entry) return null
  if (Date.now() - entry.storedAt > ttlMs) return null
  // A later call to the same server that was not read-only may have changed what this result described, so the stored copy is no longer an answer.
  const wroteAt = getBashOutput(mcpOutputId(markerSessionId, `write:${toolName.split('__')[1] ?? ''}`))?.storedAt
  if (wroteAt !== undefined && wroteAt >= entry.storedAt) return null
  // The session's own Edit, Write or shell command may have changed what an MCP server showed (a file it read); only an `mcp__` result is judged by it, since a WebSearch or Agent answer does not describe the working tree.
  if (toolName.startsWith('mcp__')) {
    const editedAt = getBashOutput(mcpOutputId(markerSessionId, SESSION_EDIT_KEY))?.storedAt
    if (editedAt !== undefined && editedAt >= entry.storedAt) return null
  }
  // The entry's own id: behind a pointer it names the newest answer, which is the text a recall of it prints.
  return entry.id
}

/** Note that a call to this tool's server was not read-only, so every result stored for that server before now stops being served. The marker is a small blob keyed by session and server, because the hook that stores a result and the hook that serves it run in different processes. */
export function markMcpServerWrite(sessionId: string, toolName: string): void {
  writeSessionMarker(sessionId, `write:${toolName.split('__')[1] ?? ''}`)
}

// Keys of the session-wide markers. A server name never holds `*` or `held`, so neither collides with a per-server marker.
const SESSION_EDIT_KEY = 'write:*'
const SESSION_HELD_KEY = 'held:*'

function writeSessionMarker(sessionId: string, key: string): void {
  if (!sessionId) return
  const id = mcpOutputId(sessionId, key)
  const entry: BashOutputEntry = { id, command: MCP_WRITE_MARKER_COMMAND, output: '', exitCode: 0, storedAt: Date.now(), sizeBytes: 0 }
  storeBlob(BASH_OUTPUT_SUBDIR, id, entry, { structural: RECORD_STRUCTURAL })
}

/** True when {@link noteMcpResultHeld} ran for this session. */
export function holdsMcpResult(sessionId: string): boolean {
  return sessionId !== '' && getBashOutput(mcpOutputId(sessionId, SESSION_HELD_KEY)) !== null
}

/** Note that this session holds a stored MCP result, so a later edit has something to end. Written on each store, since the shared cache may drop the marker while results it covers remain. */
export function noteMcpResultHeld(sessionId: string): void {
  if (!sessionId) return
  writeSessionMarker(sessionId, SESSION_HELD_KEY)
}

/** Note that the session's own Edit, Write or shell command may have changed what its stored MCP results described, so none stored before now is served. Writes only when the session holds a stored MCP result, so an edit in a session with no MCP use costs one failed read and no write. Returns whether a marker was written. */
export function markMcpSessionEdit(sessionId: string): boolean {
  if (!holdsMcpResult(sessionId)) return false
  writeSessionMarker(sessionId, SESSION_EDIT_KEY)
  return true
}
