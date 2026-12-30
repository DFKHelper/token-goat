/** Shared helpers for hook handlers (Layers 5+). Ports the small accessor surface of Python's `hooks_common.py`: read tool name / input / file path off a {@link HookEvent}, and build the four {@link HookOutput} variants. The heavier `hooks_common.py` machinery (watchdog, session mutation, stat recording) belongs to later layers. */

import type { HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { recordStat, savedTokensFromBytes } from './stats.js'
import { countRedactionPlaceholders } from './secret_redact.js'
import { loadConfig } from './config.js'
import { neutralizeOutsideFences } from './injection_scan.js'
import { displaySafeText, resolveToolPath } from './paths.js'
import { detectHarness } from './bridges/registry.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { getCompactedAt } from './session.js'
import { isWithinQuietHours } from './util.js'

/** Return the event's tool name, or `undefined` for non-tool events. */
export function getToolName(event: HookEvent): string | undefined {
  return event.toolName
}

/** Return the event's tool input object (already defaulted to `{}` upstream). */
export function getToolInput(event: HookEvent): Record<string, unknown> {
  return event.toolInput
}

/** The folder a search names: `path`, else Copilot CLI's plural `paths` (a string, or a list of strings joined by a newline so two lists of folders never share a key); undefined when none is named. */
export function searchFolderArgument(toolInput: Record<string, unknown>): string | undefined {
  const named = searchFolderList(toolInput)
  return named.length > 0 ? named.join('\n') : undefined
}

/** Every folder a search names, in order: `path`, else `paths` as a string or a list of strings. */
export function searchFolderList(toolInput: Record<string, unknown>): string[] {
  const single = toolInput['path']
  if (typeof single === 'string') return [single]
  const plural = toolInput['paths']
  if (typeof plural === 'string') return [plural]
  return Array.isArray(plural) ? plural.filter((p): p is string => typeof p === 'string') : []
}

/** Extract the edited/read file path from the tool input. Checks `file_path` first (Read/Edit/Write and most other tools), then falls back to `notebook_path` (NotebookEdit's actual tool-input key) when `file_path` is absent. Returns the string value when present and non-empty, otherwise `undefined`. A non-string value (malformed payload) is treated as absent rather than coerced. A relative path is resolved against the payload's `cwd` ({@link resolveEventPath}). */
export function getFilePath(event: HookEvent): string | undefined {
  const value = event.toolInput['file_path']
  if (typeof value === 'string' && value !== '') return resolveEventPath(event, value)
  const notebookValue = event.toolInput['notebook_path']
  return typeof notebookValue === 'string' && notebookValue !== '' ? resolveEventPath(event, notebookValue) : undefined
}

/** True for a read the pre hook books: Claude Code's `Read`, or Copilot CLI's `view`, which reaches the hooks under its own name. */
export function isReadEvent(event: HookEvent): boolean {
  return event.toolName === 'Read' || event.toolName === 'view'
}

/** The file a read event names: `file_path`, else the `path` key Copilot CLI's reads carry, whichever name the event arrives under. */
export function getReadTarget(event: HookEvent): string | undefined {
  const fromFilePath = getFilePath(event)
  if (fromFilePath !== undefined) return fromFilePath
  const viewPath = event.toolInput['path']
  return typeof viewPath === 'string' && viewPath !== '' ? resolveEventPath(event, viewPath) : undefined
}

/** Resolve a path taken from the tool input against the payload's `cwd` when it is relative; an absolute path comes back unchanged. See {@link resolveToolPath}. */
export function resolveEventPath(event: HookEvent, file: string): string {
  return resolveToolPath(file, getCwd(event))
}

/** Every file an edit touched: the entries of a `file_paths` array, then {@link getFilePath}'s single path when the array does not already hold it, each once. `file_paths` is how a tool that edits several files in one call reaches the post-edit handler (VS Code's multi_replace_string_in_file and apply_patch, whose paths hooks_cli.ts reads out of `replacements[]` and the patch text). Non-string and empty entries are skipped. */
export function getFilePaths(event: HookEvent): string[] {
  const out: string[] = []
  const list = event.toolInput['file_paths']
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (typeof entry !== 'string' || entry === '') continue
      const resolved = resolveEventPath(event, entry)
      if (!out.includes(resolved)) out.push(resolved)
    }
  }
  const single = getFilePath(event)
  if (single !== undefined && !out.includes(single)) out.push(single)
  return out
}

/** Whether a Bash tool input asks for a background run: Claude Code sends `run_in_background`, Qwen Code and Gemini CLI send `is_background` (their shell tool's argument), Copilot CLI sends `mode: "async"`. Only a literal `true` counts; the keys are read, never renamed, as the whole input goes back to the host. */
export function isBackgroundCall(toolInput: Record<string, unknown>): boolean {
  return toolInput['run_in_background'] === true || toolInput['is_background'] === true || toolInput['mode'] === 'async'
}

/** Extract the working directory a hook event's wire payload carries, validated as a string. Replaces six unchecked `event.raw['cwd']` cast sites across hooks_bash.ts/hooks_session.ts/hooks_read.ts (two used `as string | undefined` with no runtime check, so a non-string cwd would throw inside runGit() and be silently swallowed by the caller's try/catch). Returns `undefined` (never a baked-in fallback) so each caller keeps its own default -- hooks_bash.ts wants `null`, hooks_read.ts wants `process.cwd()`. */
export function getCwd(event: HookEvent): string | undefined {
  const value = event.raw && typeof event.raw === 'object' ? event.raw['cwd'] : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Extract the hook payload's `transcript_path` field, when present and non-empty. Prefer this over `session.ts::getTranscriptPath()`'s module-level accessor when an event is already in hand (see hooks_compact.ts). */
export function getTranscriptPath(event: HookEvent): string | undefined {
  const value = event.raw && typeof event.raw === 'object' ? event.raw['transcript_path'] : undefined
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Extract a string body from a raw hook event's `tool_response`, trying `keys` in order and returning the first string value found. `tool_response` shapes vary by tool and harness (`output`, `body`, `text`, `content` are all used by different tools) -- callers pass their own priority order rather than this helper guessing one, since a shared default order could silently change which field wins for a caller that genuinely depends on its own priority. A present-but-EMPTY string does not win. Claude Code always sends both `stdout` and `stderr` for Bash, so a command that wrote only to stderr arrives as `{stdout: '', stderr: '...'}`; stopping at the empty `stdout` returned '' and every output-gated post-Bash path did nothing. Measured on recorded harness traffic: 24 of 186,335 real Bash results. Empty means "this field carried no output", which is exactly the case a later key should be allowed to answer. */
export function extractToolResponseField(raw: Record<string, unknown>, keys: readonly string[]): string {
  const resp = raw['tool_response']
  if (typeof resp === 'string') return resp
  if (resp !== null && typeof resp === 'object') {
    const r = resp as Record<string, unknown>
    const path = resolveToolResponseFieldPath(r, keys)
    if (path !== null) return readAtPath(r, path)
  }
  return ''
}

/** Nested paths probed after the flat key walk fails, in order: `file.content` and `task.output`. Claude Code's `Read` result is `{type: 'text', file: {filePath, content, numLines, startLine, totalLines}}` -- CAPTURE, 13,324 of 13,324 object-shaped Read results in the recorded session corpus. Neither `type` nor `file` appears in any key list, and the body lives one level down at `file.content`, so a flat walk resolved nothing and every Read-shaped consumer read the empty string. That is why `read:served_elide` never fired on the wire. A TaskOutput poll keeps its text under `task.output`, so a rewrite is written back in that shape. */
const NESTED_TOOL_RESPONSE_PATHS: readonly (readonly string[])[] = [['file', 'content'], ['task', 'output']]

/** Read the string at `path` in `resp`; '' when the path does not land on a string. */
function readAtPath(resp: Record<string, unknown>, path: readonly string[]): string {
  let cur: unknown = resp
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object') return ''
    cur = (cur as Record<string, unknown>)[seg]
  }
  return typeof cur === 'string' ? cur : ''
}

/** The single field-selection rule shared by {@link extractToolResponseField} (which reads the resolved field) and {@link replaceToolResponseField} (which replaces it). Returns the path to the first non-empty string field, or null when nothing resolves. These two must never be parallel loops. A rewrite that lands in a different field than the one the handler read the body from silently corrupts the result the model sees: the original body survives in its own field and the replacement appears somewhere the tool's schema never meant to carry it. One resolver, two consumers. */
export function resolveToolResponseFieldPath(
  resp: Record<string, unknown>,
  keys: readonly string[],
): readonly string[] | null {
  for (const key of keys) {
    if (typeof resp[key] === 'string' && resp[key] !== '') return [key]
  }
  for (const path of NESTED_TOOL_RESPONSE_PATHS) {
    if (readAtPath(resp, path) !== '') return path
  }
  return null
}

/** Shallow-clone `resp` with the one text-bearing field replaced by `newText`. Returns null when {@link resolveToolResponseFieldPath} resolves nothing, so the caller can fall back. The clone is deliberate, and building a fresh object from a per-tool key map is the bug this function exists to avoid. Claude Code's Bash result carries at least seven optional extra keys beyond its base shape (CAPTURE, recorded session corpus): `gitOperation`, `returnCodeInterpretation`, `backgroundTaskId`, `backgroundCwdHint`, `persistedOutputPath`, `persistedOutputSize`, `staleReadFileStateHint`, `timedOutAfterMs`. A whitelist drops every one of them, and dropping `persistedOutputPath` in particular takes away the model's only handle on a capped output. */
export function replaceToolResponseField(
  resp: Record<string, unknown>,
  keys: readonly string[],
  newText: string,
): Record<string, unknown> | null {
  const path = resolveToolResponseFieldPath(resp, keys)
  if (path === null) return null
  const root: Record<string, unknown> = { ...resp }
  let cur = root
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i] as string
    const child = cur[seg]
    if (child === null || typeof child !== 'object') return null
    const cloned: Record<string, unknown> = { ...(child as Record<string, unknown>) }
    cur[seg] = cloned
    cur = cloned
  }
  cur[path[path.length - 1] as string] = newText
  return root
}

/** Shared `extractToolResponseField` key order for Bash/Grep/Read, which all prefer `output` over `body`. `stdout` is last but is the key Claude Code itself actually uses: its Bash `tool_response` is `{stdout, stderr, interrupted, isImage, noOutputExpected}`, carrying none of the four names ahead of it. Without it every post-Bash path that needs the command's output (the bash-output cache, the `gh api` scope/`--jq` hints, the failing-test-runner advisory, compound-command compression) read an empty string and did nothing on the harness token-goat primarily targets. It is appended rather than promoted so no harness that does send `output`/`content`/`text`/`body` changes which field wins. `stderr` is last of all, so it only answers when every earlier field is missing or empty. A command that writes only to stderr (a compiler diagnostic, a linter that reports on the error stream) still produced real output the post-Bash paths should see; without this the whole result read as empty. */
export const OUTPUT_FIRST_TOOL_RESPONSE_KEYS: readonly string[] = ['output', 'content', 'text', 'body', 'stdout', 'stderr']

/** Shared `extractToolResponseField` key order for WebFetch/Skill, which prefer `body` over `content`. `result` is appended for the same reason `stdout` is above: Claude Code's WebFetch `tool_response` is `{result, url, code, codeText, bytes, durationMs}`, so the fetched page body arrives under `result` and nothing else. Without it the injection scan, the secret redaction and the body cache all ran against an empty string on every real fetch. */
export const BODY_FIRST_TOOL_RESPONSE_KEYS: readonly string[] = ['output', 'body', 'text', 'content', 'result']

/** Return true when a tool_response is an MCP `CallToolResult` carrying an in-band `isError: true` -- a genuine tool-level failure ("tool not found", bad params, a downstream API error surfaced through MCP) rather than a hard transport failure. Such a response is still a normal, successful protocol round trip, so {@link extractToolResultText} happily returns its text; every caller that caches into the session dedup store must exclude it, or a one-off or transient error is served back to every identical retry until the dedup window ages out. Lives beside extractToolResultText, not in the one hook that first needed it: the rule is a condition on that function's output, and hooks_websearch.ts cached past it into the same store for exactly as long as the rule lived somewhere a second caller would not think to look. */
export function isMcpErrorResponse(raw: Record<string, unknown>): boolean {
  const tr = raw['tool_response']
  if (!tr || typeof tr !== 'object') return false
  return (tr as Record<string, unknown>)['isError'] === true
}

/** Every `type` the MCP schema gives a content block. An allowlist rather than "has a string type", because both directions of that looser test are wrong: an ordinary structured array like `[{type:'status',value:'ok'}]` would be mistaken for blocks and lose its JSON representation, while the array this is really trying to recognise is exactly the one whose members are these. PROVENANCE: FORMAT-DERIVED from the MCP schema's ContentBlock union (TextContent, ImageContent, AudioContent, EmbeddedResource, ResourceLink) at modelcontextprotocol.io/specification. */
const MCP_CONTENT_BLOCK_TYPES = new Set(['text', 'image', 'audio', 'resource', 'resource_link'])

/** Join the `text` field of every block in an MCP content array. Returns null when `blocks` is not a content-block array at all, which tells the caller to keep looking. Returns '' for a recognised array of typed blocks that carries no text -- an image-only result, say -- which the caller must treat as final: falling through from there reaches the JSON.stringify terminal, which ships a base64 image to the model as tens of kilobytes of text in place of the picture it replaced. */
function blocksToText(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null
  const parts: string[] = []
  let recognised = false
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    const type = rec['type']
    if (typeof type === 'string' && MCP_CONTENT_BLOCK_TYPES.has(type)) recognised = true
    if (typeof rec['text'] === 'string') {
      parts.push(rec['text'])
      continue
    }
    // An EmbeddedResource keeps its text one level down, under `resource`. Read only at the top level it looks like a block with nothing textual in it, and the caller would then leave the whole payload alone -- which for a remote server's text means reaching the model with no fence, no redaction and no cache entry.
    const resource = rec['resource']
    if (resource !== null && typeof resource === 'object') {
      const nested = (resource as Record<string, unknown>)['text']
      if (typeof nested === 'string') parts.push(nested)
      continue
    }
    // A ResourceLink has no `text` and no `resource`: everything it says to the model is in `name`, `uri` and the optional `description`, and all three are the remote server's own words. Read as textless, the whole block made a link-only result extract to '' -- which every caller treats as "nothing to do here" -- so a credential sitting in a description, or an instruction aimed at the model, reached it with no redaction, no injection scan and no fence. `name` and `uri` are pulled in beside the description rather than left behind because {@link isTextualContentBlock} then reports this block as fully represented by the extracted text, and a rewrite that dropped the link's target would be trading one silent loss for another.
    if (rec['type'] === 'resource_link') {
      const link = ['name', 'uri', 'description'].map((k) => rec[k]).filter((v): v is string => typeof v === 'string' && v !== '')
      if (link.length > 0) parts.push(link.join(' '))
    }
  }
  if (parts.length > 0) return parts.join('\n')
  return recognised ? '' : null
}

/** Pull the textual result out of a tool_response payload. Handles the plain string form, the Anthropic MCP `{ content: [{type:'text', text}] }` array (also what Agent/subagent tool results carry, since HookEvent.raw's wire shape is uniform across tool types, not MCP-specific), the same array delivered bare with no `content` wrapper (which is how several MCP servers' PostToolUse payloads actually arrive -- see `tests/fixtures/mcp_bare_array_payloads.ts`), the common `{output|text|body|content}` string fields, and finally a JSON.stringify fallback so structured results still cache. A block array that carries no text at all returns '' rather than reaching that fallback: every caller reads '' as "nothing to do here" and leaves the payload alone, which is what an image-only result needs. */
export function extractToolResultText(raw: Record<string, unknown>): string {
  const tr = raw['tool_response']
  if (typeof tr === 'string') return tr
  if (!tr || typeof tr !== 'object') return ''
  const bare = blocksToText(tr)
  if (bare !== null) return bare
  const resp = tr as Record<string, unknown>
  const content = resp['content']
  const joined = blocksToText(content)
  if (joined !== null) return joined
  for (const key of ['output', 'text', 'body']) {
    if (typeof resp[key] === 'string') return resp[key] as string
  }
  if (typeof content === 'string') return content
  try {
    return JSON.stringify(resp)
  } catch {
    return ''
  }
}

/** The array itself when `value` is an MCP content-block array, else null. Deliberately stricter than {@link blocksToText}'s acceptance, which also answers for an untyped `[{text}]` so no text is ever missed: this one gates a rewrite that RESHAPES the payload, and reshaping something that merely resembles a content array would corrupt it. At least one member must carry a type from {@link MCP_CONTENT_BLOCK_TYPES}. */
function asContentBlocks(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null
  const blocks = value.filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
  const typed = blocks.some((b) => typeof b['type'] === 'string' && MCP_CONTENT_BLOCK_TYPES.has(b['type']))
  return typed ? blocks : null
}

/** The MCP content blocks a tool_response carries, whether delivered bare or wrapped under `content` (both shapes arrive in practice -- see `tests/fixtures/mcp_bare_array_payloads.ts`), or null when the response is not block-shaped at all. */
export function mcpContentBlocks(raw: Record<string, unknown>): Record<string, unknown>[] | null {
  const tr = raw['tool_response']
  if (tr === null || typeof tr !== 'object') return null
  return asContentBlocks(tr) ?? asContentBlocks((tr as Record<string, unknown>)['content'])
}

/** True when everything a block says to the model is words {@link blocksToText} already extracted -- a text block, an EmbeddedResource holding `text`, or a ResourceLink. A rewrite carrying that extracted text represents such a block completely, so it must NOT also ship the block verbatim: an unfenced, unredacted copy of the remote server's words sitting beside the fenced one defeats the fence entirely. Everything else -- image, audio, a blob-only resource -- carries a payload no string can stand in for, and is preserved untouched by {@link withPreservedBlocks}. */
export function isTextualContentBlock(block: unknown): boolean {
  if (block === null || typeof block !== 'object') return false
  const rec = block as Record<string, unknown>
  if (typeof rec['text'] === 'string') return true
  if (rec['type'] === 'resource_link') return true
  const resource = rec['resource']
  return resource !== null && typeof resource === 'object' && typeof (resource as Record<string, unknown>)['text'] === 'string'
}

/** Attach to a string rewrite the blocks that string cannot carry, so a mixed text+image MCP result keeps its picture. Without this the rewrite collapsed the whole content array to a bare string and every image, audio and blob block in it was simply gone -- a 220 KB image silently dropped in exchange for fencing the text beside it. Returns `output` untouched for anything that is not a rewrite and when there is nothing non-textual to preserve, so callers wrap unconditionally rather than re-deriving the condition per branch (the per-branch pattern is how the redaction bypass shipped seven times). */
export function withPreservedBlocks(output: HookOutput, blocks: readonly Record<string, unknown>[]): HookOutput {
  if (output.hookType !== 'rewriteOutput' || blocks.length === 0) return output
  return { ...output, updatedBlocks: [{ type: 'text', text: output.updatedOutput }, ...blocks] }
}

/** Whether the host has no field that replaces a tool result, so a rewriteOutput never reaches the model. VS Code reads only `additionalContext` and a block (see bridges/vscode_hooks.ts); Codex refuses a reply carrying an unknown key such as `updatedToolOutput` (https://developers.openai.com/codex/hooks). A handler that holds something it must deliver (an evidence receipt) sends it as context there instead of folding it into a rewrite. */
export function dropsResultRewrite(): boolean {
  return /^(?:vscode|codex|grok|kimi|openclaw)$/.test(detectHarness())
}

/** Build a `pass` output — let the tool call proceed unchanged. */
export function passOutput(): HookOutput {
  return { hookType: 'pass' }
}

/** Build a `deny` output — block the tool call and surface `message`. A deny is the one message token-goat sends that is shaped as an instruction the model is meant to obey, so the `[tg]` prefix is authority: everything after it reads as token-goat speaking. Deny messages routinely interpolate file-derived text -- a basename, a path, a symbol name -- and a repository chooses those. Two consequences, both closed here rather than at the ~45 call sites, since a call site added later would not know to do it: The message is neutralized so an interpolated `[tg]`/`[token-goat: ...]` cannot forge a second marker mid-message, and the prefix is now unconditional. It used to be skipped when the message already began with `[tg]`, which was meant to avoid doubling token-goat's own prefix -- but no caller passes one, and a file named `[tg] ...` did begin with it, so the check handed the attacker the prefix itself: the marker the model saw was the repository's bytes, not ours. A doubled prefix is a cosmetic defect; a forged one is not. */
export function denyOutput(message: string): HookOutput {
  return { hookType: 'deny', message: `[tg] ${neutralizeOutsideFences(message)}` }
}

/** The policy refusals (a walk of a whole disk, a blocked fetch, a write-safety stop) built by {@link policyDenyOutput}; hint_target.ts's sharpenRepeatedDeny never turns one into an allow. */
const POLICY_DENIES = new WeakSet<HookOutput>()

/** A `deny` that guards the machine or a configured rule, not advice about a read: the repeat-deny circuit breaker leaves it a refusal however often the call returns. */
export function policyDenyOutput(message: string): HookOutput {
  const output = denyOutput(message)
  POLICY_DENIES.add(output)
  return output
}

/** True for an output {@link policyDenyOutput} built. */
export function isPolicyDeny(output: HookOutput): boolean {
  return POLICY_DENIES.has(output)
}

/** Build a `context` output — let the call proceed but inject `context`. `correlators` names the file path(s) the hint points at, for efficacy tracking only; it is stripped in relay.ts before the output reaches a harness, so passing it never changes a single byte the model sees. Omit it only when the hint genuinely names no file. */
export function contextOutput(context: string, correlators?: readonly string[]): HookOutput {
  return correlators === undefined ? { hookType: 'context', context } : { hookType: 'context', context, correlators }
}

/** A `context` output that is advice and nothing else (a nudge toward a cheaper command): inside hints.quiet_hours it is a plain pass, built before any hint ledger sees it, so a dropped hint is never counted as shown. Refusals, rewrites, injection warnings and the note naming a stored output keep using contextOutput and are never silenced. */
export function adviceOutput(context: string, correlators?: readonly string[]): HookOutput {
  return isWithinQuietHours(loadConfig().hints.quiet_hours) ? passOutput() : contextOutput(context, correlators)
}

/** recordStat for an advice hint, skipped inside hints.quiet_hours for the same reason adviceOutput drops the hint. */
export function recordHintStat(kind = 'session_hint'): void {
  if (!isWithinQuietHours(loadConfig().hints.quiet_hours)) recordStat(kind, 0, 0)
}

/** Count the session hint stat for a decision that may be a deny or advice: a deny counts as it always did, advice that quiet hours turned into a pass does not. Returns the decision so a caller can `return hintGiven(...)`. */
export function hintGiven(out: HookOutput): HookOutput {
  if (out.hookType !== 'pass') recordStat('session_hint', 0, 0)
  return out
}

/** What a rewrite saved, for callers that replace tool output with something smaller. `originalBytes` is the size of the text the model WOULD have received; the helper subtracts the emitted size itself rather than trusting a caller-computed delta, so the recorded saving can never disagree with the string actually returned. */
export interface RewriteSavings {
  /** Registered stat kind. Must appear in `stats.ts`'s KIND_TO_SOURCE or it silently files as `other`. */
  kind: string
  originalBytes: number
  /** What this rewrite acted on, for the stats row's `detail` column. Without it a kind records how much it saved and never what it touched, which is enough to total a benefit and not enough to measure a cost. */
  detail?: string
}

/** Whether this emit is the place that books its `secret_redacted` count. `'count-here'` is the default and what nearly every caller wants: the placeholders in the text being emitted are counted and recorded now. `'counted-elsewhere'` exists because two handlers book the same count at a point that covers branches this emit does not, and counting again here would double-book the identical placeholders into a number the project asks readers to believe. A caller passing it must say in a comment where the count is booked instead, because a silent opt-out is indistinguishable from a forgotten one. */
export type RedactionAccounting = 'count-here' | 'counted-elsewhere'

/** Emit a `rewriteOutput` and record its accounting -- both the secrets the redaction stripped from the emitted text and, when the caller passes `savings`, the bytes the rewrite removed. Both live here for the same reason. `postBashOutputHandler` has two rewrite returns and `postTaskOutputHandler` three, and a hand-written `recordStat` beside each is the same per-branch fragility in the accounting that the redaction-bypass class is in the security: the branch someone adds next is the one that forgets. Routing every emit through one function means a new branch accounts for itself. Both poll-diff handlers shipped with literally zero stat calls of any kind, so their entire savings were invisible -- exactly that failure, already realised. The two halves belong in different places and this is the second one. The redaction itself goes at the point the risky value ARRIVES, so a later branch inherits it -- placing it beside a single emit is how the same leak has shipped seven times. But the COUNT belongs at the emit, because whether a redaction protected anything is branch-dependent in a way the redaction is not: on a `pass` the harness's own raw output is what reaches the model, so crediting a redaction there would report a protection that did not apply to what was actually shown. The count comes from the emitted text rather than from the redaction's own return value, because most of these branches emit only part of it -- a suffix delta, a truncated prefix, or a notice that replaces the output outright. See `countRedactionPlaceholders` for why that is the honest number and what it deliberately gets wrong. `detail` is the stat's source label (`'bashoutput'`, `'taskoutput'`, ...), matching the `subdir` argument the disk-cache path passes so both surfaces group the same way in `token-goat stats`. */
export function emitRewrite(
  updatedOutput: string,
  detail: string,
  savings?: RewriteSavings,
  redaction: RedactionAccounting = 'count-here',
): HookOutput {
  // A rewrite the host drops is passed instead, and no saving or redaction is booked for bytes that were delivered unchanged.
  if (dropsResultRewrite()) return passOutput()
  if (redaction === 'count-here') {
    const count = countRedactionPlaceholders(updatedOutput)
    if (count > 0) recordStat('secret_redacted', 0, count, undefined, detail)
  }
  if (savings !== undefined) {
    const bytesSaved = savings.originalBytes - Buffer.byteLength(updatedOutput, 'utf-8')
    // Floored at 0 rather than skipped: `savings.originalBytes` can be a harness delivery-preview ceiling far smaller than the raw reduction the `isRewriteWorthwhile` gate cleared (see deliveredOutputBytes in src/delivery_cap.ts), so a genuinely worthwhile rewrite can still compute a non-positive capped credit. Recording nothing there would make the rewrite's own kind invisible to `token-goat stats` and to anything selecting on it, which is a worse failure than an honest zero -- a stat kind that logs a NEGATIVE saving is what corrupts a summed total, not one that logs zero.
    const credited = Math.max(0, bytesSaved)
    recordStat(savings.kind, credited, savedTokensFromBytes(credited), undefined, savings.detail)
  }
  return { hookType: 'rewriteOutput', updatedOutput }
}

/** {@link emitRewrite}, except a rewrite that would emit exactly `original` passes through instead. The fence and the redaction are both unconditional now, so the third-party-content hooks build their emitted string first and only then know whether anything actually changed. Rewriting the harness's output with a byte-identical copy is not free: it makes a larger hook response, it stops `hookType` distinguishing "we changed this" from "we looked at this", and it would defeat the `injection.enabled` opt-out, whose whole point is that a user who switches the subsystem off gets the untouched output back. */
export function emitRewriteIfChanged(original: string, emitted: string, detail: string): HookOutput {
  // An empty original means nothing was extracted: the host's text stays, never a fenced empty copy of it.
  if (original === '' || emitted === original) return passOutput()
  return emitRewrite(emitted, detail)
}

/** {@link emitRewrite} with `context` delivered beside the rewritten body instead of inside it (see the `context` field of HookOutput's `rewriteOutput`). The saving booked is net of the context, because those bytes reach the model too. Where emitRewrite passes instead (VS Code), the context goes with it: it describes a rewrite that never happened. */
export function emitRewriteWithContext(updatedOutput: string, context: string, detail: string, savings: RewriteSavings): HookOutput {
  const out = emitRewrite(updatedOutput, detail, { ...savings, originalBytes: savings.originalBytes - Buffer.byteLength(context, 'utf-8') })
  return out.hookType === 'rewriteOutput' ? { ...out, context } : out
}

/** Non-empty lines in `text`, used as a match-count proxy for tools whose output is a flat newline-separated list (one line per matched file/line/path). Shared by Grep and Glob's dedup-hint handlers via {@link makeDedupHintHandlers}. */
export function countNonEmptyLines(text: string): number {
  return text.split(/\r\n|\r|\n/).filter((line) => line.length > 0).length
}

/** Estimate the number of results (files/matches) in a Grep/Glob tool_response body, for the session dedup-hint recall count (see {@link makeDedupHintHandlers}). Claude Code's Grep tool prefixes `files_with_matches`-mode output with a `Found N file(s)` / `No files found` summary line -- confirmed against real transcript logs, e.g. `"Found 4 files\nsrc\\a.ts\nsrc\\b.ts\n..."` and `"No files found"`/`"Found 1 file\nsrc\\a.ts"`. That summary line is not itself a match: counting it via {@link countNonEmptyLines} silently inflated every non-empty `files_with_matches` result by exactly one, and misreported a genuinely empty result ("No files found", one line) as "1 match" -- the tests backing this dedup hint only ever fed it a synthetic bare file list with no header line, so the mismatch with Claude Code's real wire format went uncaught (the same injected-seam trap CLAUDE.md's "Critical path" section warns about). When present, the summary line's own count is authoritative and used directly, immune to any other line Claude Code adds after it; everything else (Grep's `content`/`count`-mode output, Glob's plain path list -- neither has this header) falls back to {@link countNonEmptyLines} unchanged. */
export function estimateResultCount(text: string): number {
  const firstLine = text.split(/\r\n|\r|\n/).find((line) => line.trim().length > 0)
  if (firstLine !== undefined) {
    const trimmed = firstLine.trim()
    if (/^No (?:files|matches) found\.?$/i.test(trimmed)) return 0
    const found = /^Found (\d+) (?:files?|matches?)\.?$/i.exec(trimmed)
    if (found) return Number.parseInt(found[1]!, 10)
  }
  return countNonEmptyLines(text)
}

/** Result counts a Grep or Glob tool_response carries (CAPTURE, Claude Code 2.1.281, plus transcript `toolUseResult` rows): `numFiles` for files_with_matches, count mode and Glob, `numLines` for content mode, whose `numFiles` stays 0 even when it matched, `numMatches` for count mode. */
const RESULT_COUNT_KEYS = ['numFiles', 'numLines', 'numMatches'] as const

/** The result count a structured Grep/Glob tool_response states, the largest of {@link RESULT_COUNT_KEYS} present, or null when it states none (a text response, or a harness that sends one). A files_with_matches Grep and every Glob on Claude Code send only these fields and no text, so a text estimate alone reads them as zero. */
export function structuredResultCount(raw: Record<string, unknown>): number | null {
  const response = raw['tool_response']
  if (response === null || typeof response !== 'object') return null
  const counts = RESULT_COUNT_KEYS.map((k) => (response as Record<string, unknown>)[k]).filter((v): v is number => typeof v === 'number')
  return counts.length > 0 ? Math.max(...counts) : null
}

/** Build the `post_tool_use` / `pre_tool_use` handler pair backing a tool's session-scoped "you already ran this exact query, here's the recall count" advisory hint. Factors out the identical handler bodies shared by Grep and Glob (see hooks_grep.ts / hooks_glob.ts): both record each call's match count keyed by a tool-specific signature, then on a later identical call whose recorded match count meets a tool-specific config threshold, emit a context advisory instead of letting the call silently re-run. The signature shape itself (`buildSignature`) stays genuinely tool-specific and is supplied by the caller, not shared. */
export function makeDedupHintHandlers(opts: {
  toolName: string
  buildSignature: (toolInput: Record<string, unknown>) => string | null
  recordQuery: (signature: string, matchCount: number) => void
  getMatchCount: (signature: string) => number | null
  minMatchesConfigKey: 'grep_dedup_min_matches' | 'glob_dedup_min_matches'
  statName: string
  /** The (sub)agent scope of a hook event, normally sessionStateKey: an agent never sees another agent's result, so its repeat is not a repeat for the agent that ran it. */
  scopeKey: (event: HookEvent) => string
}): { post: (event: HookEvent) => HookOutput; pre: (event: HookEvent) => HookOutput } {
  // The stored key carries the compaction epoch and the agent: a compaction takes the earlier result out of the model's context, so a repeat after it must not be reported as already run.
  const scopedSignature = (event: HookEvent, signature: string): string => JSON.stringify([getCompactedAt(), opts.scopeKey(event), signature])
  const post = (event: HookEvent): HookOutput => {
    try {
      if (getToolName(event) !== opts.toolName) return passOutput()
      const signature = opts.buildSignature(getToolInput(event))
      if (signature === null) return passOutput()
      opts.recordQuery(scopedSignature(event, signature), structuredResultCount(event.raw) ?? estimateResultCount(extractToolResponseField(event.raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)))
      return passOutput()
    } catch {
      return passOutput()
    }
  }

  const pre = (event: HookEvent): HookOutput => {
    try {
      if (getToolName(event) !== opts.toolName) return passOutput()
      const toolInput = getToolInput(event)
      const signature = opts.buildSignature(toolInput)
      if (signature === null) return passOutput()
      const priorCount = opts.getMatchCount(scopedSignature(event, signature))
      if (priorCount === null) return passOutput()
      if (priorCount < loadConfig().hints[opts.minMatchesConfigKey]) return passOutput()

      recordHintStat(opts.statName)
      // The model's own search string, and a model very often greps for a literal it just read out of a file, so the value is repository-influenced. The note below leaves on the context channel, which unlike the deny channel neither fences its payload nor escapes the markers token-goat speaks in. displaySafeText rather than displaySafePath because this is a pattern, not a path.
      const pattern = displaySafeText(typeof toolInput['pattern'] === 'string' ? toolInput['pattern'] : '')
      return adviceOutput(
        'Note: an identical ' + opts.toolName + ' for ' + echoedValue(pattern) + ' already ran this session and returned ' +
          priorCount + (priorCount === 1 ? ' match' : ' matches') +
          '. If that result already answers this, you can skip re-running it.',
      )
    } catch {
      return passOutput()
    }
  }

  return { post, pre }
}
