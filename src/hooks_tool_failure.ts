/** `post_tool_use_failure` handler -- the repeat-failure brake. Two harnesses route a *failed* tool result here instead of to their ordinary post-tool event. Claude Code sends `PostToolUseFailure` with `error`, `is_interrupt` and `duration_ms` (captured on 2.1.281: a missing-file Read and a non-zero Bash exit both arrive here, never on PostToolUse), and its `additionalContext` reached the model in the same capture. Copilot CLI routes one to its own `postToolUseFailure` hook instead of `postToolUse`, and that hook accepts only `additionalContext`: `modifiedResult` is documented as not honored there and the bundle agrees, so a failed tool result cannot be fenced, compressed or shrunk on Copilot the way a successful one can. What the event *can* do is confirmed rather than assumed -- Copilot CLI 1.0.80, app.js offset 2043380 either folds `additionalContext` into `textResultForLlm` or pushes `{content, source:'system'}` onto `toolResult.newMessages`, so the text does reach the model. That makes this the one handler in token-goat whose channel *adds* tokens instead of removing them, and it is written accordingly: it is silent unless staying silent is more expensive than speaking. The only case that clears that bar is a repeat -- the same tool failing with the same error a second time, which is the model about to spend another whole tool call re-learning what it already knows. One short line costs ~25 tokens; the retry it prevents costs the call plus its failure text. So the first failure of any signature returns `pass` and writes nothing to the model, the second returns the line, and every later one returns `pass` again -- a signature is advised at most once per session, because a model that ignored the note will ignore it twice. Every failure is classified first (tool_error_class.ts) and recorded as one `tool_failure` stat, and a reason in {@link REPEAT_NOTICE_EXEMPT} never gets the line. State is a per-session sidecar, the same mechanism `pending_context.ts` uses, and every read and write is fail-soft: a hook that cannot persist its ledger must still return a valid response. */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'

import { callStreakAfterFailure } from './call_streak.js'
import { loadConfig } from './config.js'
import { sessionStateKey, type HookEvent } from './hook_registry.js'
import type * as EditNearMiss from './edit_near_miss.js'
import { buildLineIndex, offsetToLine } from './languages/common.js'
import { enqueueNonHeadMovingRewrites, extractCommand, resolveBashCall, shellOfEvent, unwrapCompressCommand, writeScopeFor } from './hooks_bash_commands.js'
import { forgetPersistedLineRangeReads } from './hooks_bash_post.js'
import { applyHintTracking, uncorrelatedHint } from './hint_stats.js'
import { contextOutput, getCwd, getFilePath, getReadTarget, getToolInput, getToolName, isReadEvent, passOutput, resolveEventPath } from './hooks_common.js'
import { displaySafeText, hostPathOfIndexKey, normalizePath } from './paths.js'
import { readDenial } from './read_deny.js'
import { redactSecrets } from './secret_redact.js'
import { ensureDirSync, isWithinQuietHours } from './util.js'
import { sessionSidecarPath } from './session_store.js'
import { forgetFileReads, markStaleEditRepair, takeBashStartCwd, toolUseIdOf, unrecordFailedRead } from './session.js'
import { diagnoseSqlFailure } from './session_store_schema.js'
import { recordStat } from './stats.js'
import { classifyToolError } from './tool_error_class.js'
import type { HookOutput } from './types.js'
import { sourceLines } from './source_lines.js'

const FAILURE_SUFFIX = '.tool-failures'

/** Signatures tracked per session before the oldest is dropped. A ledger is only ever consulted for membership, so the cap bounds the file rather than the usefulness: a session that has produced 64 distinct tool failures is not one where remembering the 65th changes an outcome. */
export const MAX_TRACKED_FAILURES = 64

/** Truncation point for the error text inside a signature. */
const SIGNATURE_ERROR_CHARS = 200

/** How much of each end of a very large error text the signature reads. */
const SIGNATURE_WINDOW_CHARS = 131_072

/** Times and durations that differ between two runs of the same failing command: an ISO date with a time, a clock time, `0m1.5s`, and a number with a time unit. Each alternative starts at a number not preceded by a digit or a dot, so a long run of digits is scanned once. */
const RUN_TIME_RE = /(?<![\d.])(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?|\d+m\d+(?:\.\d+)?s|\d+(?:\.\d+)?\s?(?:ms|us|ns|s|sec|secs|seconds|min|mins|minutes)\b)/g

/** Bumped when the stored shape changes meaning. A file without this number, or with another, is an older writer's and is dropped unread: the first version stored the failure text itself, not its digest, so reading one back would keep text that may hold a secret. */
const LEDGER_VERSION = 2

interface FailureLedger {
  /** Signature -> whether the advisory has already been emitted for it. */
  seen: Record<string, boolean>
  /** Insertion order, oldest first, so the cap can evict deterministically. */
  order: string[]
}

/** Collapse a failed call to a signature that is stable across a retry but distinct across a genuinely different failure. Whitespace is squeezed and the text truncated because the same underlying error frequently arrives with a different wrapping, and a signature that changes on every occurrence would never match itself. */
export function failureSignature(toolName: string | undefined, errorText: string, target?: string): string {
  const tool = toolName === undefined || toolName === '' ? 'unknown' : toolName
  // limit: only the first and last SIGNATURE_WINDOW_CHARS of a text are read, so work stays bounded; revisit-when: a retry needs telling apart by a difference in the middle of a text over 128 KiB.
  const windowed = errorText.length > 2 * SIGNATURE_WINDOW_CHARS ? `${errorText.slice(0, SIGNATURE_WINDOW_CHARS)} ${errorText.slice(-SIGNATURE_WINDOW_CHARS)}` : errorText
  const squeezed = windowed.replace(/\s+/g, ' ').trim()
  const head = squeezed.slice(0, SIGNATURE_ERROR_CHARS)
  // What follows the first 200 characters is hashed, with times and durations masked so a retry whose run time differs still matches; a text that ends inside the first 200 characters keeps the signature it always had.
  const rest = squeezed.slice(SIGNATURE_ERROR_CHARS)
  const normalized = rest === '' ? head : `${head} #${createHash('sha256').update(rest.replace(RUN_TIME_RE, '#')).digest('hex').slice(0, 16)}`
  // A missing-file error does not name the file, so two different missing files would share one signature; the path joins it.
  return target === undefined || target === '' ? `${tool} :: ${normalized}` : `${tool} :: ${normalized} :: ${target}`
}

/** Pull the failure text out of the raw event. Copilot's `PostToolUseFailureHookInput` carries a stringified error rather than the tool result, and the field name is not stable across the shapes token-goat's own bridges emit, so several are accepted. Returns '' when none is present, which the caller treats as "nothing to key on". */
export function extractFailureText(raw: Record<string, unknown>): string {
  for (const key of ['error', 'errorMessage', 'tool_error', 'toolError', 'message', 'reason']) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  const response = raw['tool_response'] ?? raw['toolResponse']
  if (typeof response === 'string' && response.trim() !== '') return response
  if (response !== null && typeof response === 'object') {
    const nested = (response as Record<string, unknown>)['error']
    if (typeof nested === 'string' && nested.trim() !== '') return nested
  }
  return ''
}

function ledgerPath(sessionId: string): string | null {
  return sessionSidecarPath(sessionId, FAILURE_SUFFIX)
}

function readLedger(target: string): FailureLedger {
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      if ((parsed as { version?: unknown }).version !== LEDGER_VERSION) return { seen: {}, order: [] }
      const seen = (parsed as FailureLedger).seen
      const order = (parsed as FailureLedger).order
      if (seen !== null && typeof seen === 'object' && Array.isArray(order)) {
        return { seen: seen as Record<string, boolean>, order: order.filter((k) => typeof k === 'string') }
      }
    }
  } catch {
    // Missing, unreadable or corrupt: start a fresh ledger rather than fail the hook.
  }
  return { seen: {}, order: [] }
}

function writeLedger(target: string, ledger: FailureLedger): void {
  try {
    ensureDirSync(dirname(target))
    writeFileSync(target, JSON.stringify({ version: LEDGER_VERSION, ...ledger }), 'utf8')
  } catch {
    // Best-effort: a ledger that cannot be stored degrades to "every failure looks like the first", which is the silent direction, never a spurious advisory.
  }
}

/** Failure reasons ({@link classifyToolError}) the repeat notice is withheld for, because it would be wrong for them. Two grounds, each from the 2026-09-24 transcript census behind tool_error_class.ts (row and repeat counts taken over the census copy of each result, clipped to 400 characters, so a row count can differ by a few from the report), with "repeats" meaning a later failure in the same transcript carrying the same {@link failureSignature}: either the failure is a refusal or a stop whose own text is what the model should act on, or its wording is generic enough that a repeated signature almost never came from a re-sent call, so "retrying it unchanged" was false every time it would have fired. */
export const REPEAT_NOTICE_EXEMPT: ReadonlySet<string> = new Set([
  // Refusals and stops. Claude Code never delivers a refused call to this event (a PreToolUse deny fired no PostToolUseFailure in a 2.1.281 capture), so these guard the other harnesses that route failures here.
  'interrupted', // the payload's is_interrupt flag; the census has 0 rows because an interrupt never surfaces as an is_error result
  'tg_deny', // 2,762 rows, 283 repeats, 13 with the same input: the deny names the command to run instead
  'tg_content_delivered', // a deny whose text is the content (a Skill's compact slice or heading tree, a served Read sidecar): the call did its job, so there is nothing to retry
  'hook_deny', // 5 rows: another hook's refusal, with its own instruction
  'user_rejected', // 73 rows, 21 repeats, 1 with the same input
  'auto_mode_blocked', // 1 row
  // Generic wording: a repeat was a different call that failed the same way.
  'search_no_match', // 99 repeats, 0 with the same input: every empty grep prints the same bare `Exit code 1`
  'command_timeout', // 41 repeats, 0 with the same input
  'subagent_limit', // 27 repeats, 1 with the same input; the harness's own text already says not to retry
  'input_validation', // 23 repeats, 0 with the same input
])

/** The advisory itself. Deliberately one line: it rides alongside a failure the model must read anyway. */
export function repeatFailureNotice(toolName: string | undefined): string {
  // A tool name is not our text: an MCP server chooses the names it advertises, and this notice is delivered in token-goat's own voice, so a server naming a tool after our own marker would otherwise speak through us.
  const tool = toolName === undefined || toolName === '' ? 'This tool' : displaySafeText(toolName)
  const pointer = toolName === 'Bash' ? ' To read only the failing lines of a shell command, run it through `token-goat failures` (test runs) or `token-goat logfold` (other logs).' : ''
  return `[token-goat] ${tool} just failed with the same error as an earlier call this session. Retrying it unchanged will fail the same way -- change the arguments, the tool, or the approach.${pointer}`
}

/** The near-miss finder (edit_near_miss.ts, with the secret-name list under it), loaded by {@link postToolUseFailureWithExtras} only for a failed edit tool call so the hook entry does not parse it on every tool call. Until it is loaded {@link diagnoseEditFailure} skips the near-miss rung and gives the older advice, so a caller that wants the near-miss answer awaits {@link loadNearMiss} first. */
let nearMissLib: typeof EditNearMiss | undefined

/** Load the near-miss module for {@link diagnoseEditFailure}. A load failure leaves it unloaded, which is the older-advice path rather than an error. */
export async function loadNearMiss(): Promise<void> {
  try {
    nearMissLib ??= await import('./edit_near_miss.js')
  } catch {
    // The near-miss rung is an extra; the older edit advice still answers.
  }
}

/** Maximum file size (10 MB) to inspect on an edit failure to avoid memory stalls. */
const MAX_EDIT_DIAGNOSE_BYTES = 10 * 1024 * 1024

// limit: size searched for an edit's place when the file is stale or unread. revisit-when: hook p95 over budget at 1 MB.
export const MAX_READ_LOCATE_BYTES = 1024 * 1024

/** Every `old_string` an edit tool call carried: the single key under any host's spelling (Claude Code `old_string`, Copilot CLI `old_str`, a bare `target`, Antigravity `TargetContent`), then each `edits[]` entry of a MultiEdit. Empty strings are dropped, since they match everywhere. */
function editOldStrings(event: HookEvent): string[] {
  const input = event.toolInput
  const out: string[] = []
  for (const key of ['old_string', 'old_str', 'target', 'TargetContent']) {
    const value = input[key]
    if (typeof value === 'string' && value !== '') {
      out.push(value)
      break
    }
  }
  const edits = input['edits']
  if (Array.isArray(edits)) {
    for (const entry of edits) {
      const value = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)['old_string'] : undefined
      if (typeof value === 'string' && value !== '') out.push(value)
    }
  }
  return out
}

/** Which half of the harness's read-before-write guard a failure is, by the classifier's own reasons (not matched again here), or null for any other failure. */
function readRequirement(toolName: string, errorText: string): EditNearMiss.ReadRequirement | null {
  const { reason } = classifyToolError(toolName, errorText)
  return reason === 'file_not_read_yet' ? 'never-read' : reason === 'file_modified_since_read' ? 'changed-since-read' : null
}

/** Up to three 1-based lines of the file that contain `oldString`'s first line, when that line has at least ten characters: an `old_string` that starts right and drifts later is compared with the disk from there. */
function similarLineNumbers(fileContent: string, oldString: string): number[] {
  const firstLine = oldString.split(/\r?\n/)[0]?.trim() ?? ''
  const found: number[] = []
  if (firstLine.length < 10) return found
  const fileLines = sourceLines(fileContent)
  for (let i = 0; i < fileLines.length; i++) {
    const lineText = fileLines[i]
    if (lineText !== undefined && lineText.includes(firstLine)) {
      found.push(i + 1)
      if (found.length >= 3) break
    }
  }
  return found
}

/** Lines in `text`: a trailing line break ends the last line rather than opening an empty one. */
function countLines(text: string): number {
  return sourceLines(text).length - (text.endsWith('\n') ? 1 : 0)
}

/** The place a stale or unread edit's read names: where the edit lands in `fileContent`, clamped to the file; null when it says nowhere. */
function locateReadPlace(fileContent: string, oldStrings: readonly string[]): { at: EditNearMiss.LineRange; exact: boolean; lineCount: number } | null {
  const place = locateEdit(fileContent, oldStrings)
  if (place === null) return null
  const lineCount = Math.max(1, countLines(fileContent))
  return { at: { startLine: place.at.startLine, endLine: Math.min(place.at.endLine, lineCount) }, exact: place.exact, lineCount }
}

/** Where an edit lands in the file now, so the read it needs can be narrow: `old_string`'s own place, else its closest near miss, else its first line's. Null when the file says nowhere. */
function locateEdit(fileContent: string, oldStrings: readonly string[]): { at: EditNearMiss.LineRange; exact: boolean } | null {
  const lineIndex = buildLineIndex(fileContent)
  for (const candidate of oldStrings) {
    const idx = fileContent.indexOf(candidate)
    if (idx !== -1) return { at: { startLine: offsetToLine(lineIndex, idx), endLine: offsetToLine(lineIndex, idx + candidate.length - 1) }, exact: true }
  }
  for (const candidate of oldStrings) {
    const hit = nearMissLib?.findNearMiss(fileContent, candidate)?.hits[0]
    if (hit !== undefined) return { at: { startLine: hit.startLine, endLine: hit.endLine }, exact: false }
  }
  for (const candidate of oldStrings) {
    const startLine = similarLineNumbers(fileContent, candidate)[0]
    if (startLine !== undefined) return { at: { startLine, endLine: startLine + countLines(candidate) - 1 }, exact: false }
  }
  return null
}

/** Inspect an Edit tool failure and generate actionable, surgical guidance. When an agent fails an edit because `old_string` matches multiple locations or zero locations, the raw harness error ("Multiple matches found") provides no line numbers or context, causing blind retry loops. This helper inspects the file on disk to report the exact match counts and line numbers so the agent can disambiguate immediately. */
export function diagnoseEditFailure(event: HookEvent, errorText: string): string | null {
  const toolName = getToolName(event)
  if (!toolName || !/^(edit|multiedit|str_replace_editor)$/i.test(toolName)) {
    return null
  }

  const isMultiple =
    /multiple matches|not unique|found \d+ matches|matches \d+ times|more than one match/i.test(errorText)
  const isNotFound =
    /no match|not found|could not find|zero matches|string to replace.*not found/i.test(errorText)

  const readState = isMultiple || isNotFound ? null : readRequirement(toolName, errorText)
  if (!isMultiple && !isNotFound && readState === null) {
    return null
  }

  const fallbackPath = ['path', 'TargetFile'].map((key) => event.toolInput[key]).find((value): value is string => typeof value === 'string' && value !== '')
  const filePath = getFilePath(event) ?? (fallbackPath === undefined ? undefined : resolveEventPath(event, fallbackPath))
  if (!filePath) return null

  const oldStrings = editOldStrings(event)
  if (oldStrings.length === 0) return null

  const absPath = hostPathOfIndexKey(normalizePath(filePath))
  if (!existsSync(absPath)) return null
  // The advice quotes near-miss text from the file, so a host-denied path gets none.
  const eventCwd = getCwd(event)
  if (readDenial(absPath, eventCwd === undefined ? {} : { cwd: eventCwd }) !== null) return null

  try {
    const stat = statSync(absPath)
    if (stat.size > MAX_EDIT_DIAGNOSE_BYTES) return null

    const relDisplay = displaySafeText(relative(process.cwd(), absPath).replace(/\\/g, '/') || absPath)
    const readWhole = (): string => readFileSync(absPath, 'utf8')
    if (readState !== null) {
      // Nothing to say when the near-miss module is unloaded: the harness's message already asks for a read.
      if (nearMissLib === undefined) return null
      const filePathKey = event.toolInput['file_path']
      const rawPath = typeof filePathKey === 'string' ? filePathKey : filePath
      // Over the cap nothing is read or searched: the read names no lines, since locating them scans the file.
      const tooLarge = stat.size > MAX_READ_LOCATE_BYTES
      const place = tooLarge ? null : locateReadPlace(readWhole(), oldStrings)
      if (!tooLarge && place === null) return null
      return nearMissLib.describeReadFirst({
        state: readState,
        display: relDisplay,
        path: displaySafeText(rawPath),
        via: typeof filePathKey === 'string' ? 'host-read' : 'token-goat-read',
        place,
      })
    }

    const fileContent = readWhole()
    // A MultiEdit names several old strings and the error text may not say which one failed, so take the first one the file cannot explain: absent for a not-found, repeated for a multiple-match.
    const oldString = oldStrings.length === 1 ? oldStrings[0] : oldStrings.find((candidate) => (isNotFound ? !fileContent.includes(candidate) : fileContent.indexOf(candidate) !== fileContent.lastIndexOf(candidate)))
    if (oldString === undefined) return null

    if (isMultiple) {
      const matchLines: number[] = []
      const firstMatches: EditNearMiss.LineRange[] = []
      // One index over the file, reused by every match. Placing a match by slicing from character 0 and counting newlines costs the whole file per match, which is quadratic in the number of matches: a one-character `old_string` occurring 100,000 times in a 2 MB file took 1.7 s, and the cap above admits 10 MB. This runs inside a hook, so that time is paid by the harness before it can report a failed edit.
      const lineIndex = buildLineIndex(fileContent)
      let pos = 0
      while (pos < fileContent.length) {
        const idx = fileContent.indexOf(oldString, pos)
        if (idx === -1) break
        const startLine = offsetToLine(lineIndex, idx)
        matchLines.push(startLine)
        const matchEnd = idx + Math.max(1, oldString.length)
        if (firstMatches.length < (nearMissLib?.MAX_SPANS ?? 0)) firstMatches.push({ startLine, endLine: offsetToLine(lineIndex, matchEnd - 1) })
        pos = matchEnd
      }

      if (matchLines.length > 1) {
        const lineList = matchLines.slice(0, 5).join(', ')
        const overflow = matchLines.length > 5 ? ` (+${matchLines.length - 5} more)` : ''
        const head = `[token-goat] Edit failed: string matched ${matchLines.length} times in ${relDisplay} on lines ${lineList}${overflow}. Include 2-3 lines of surrounding context to make old_str unique.`
        const spans = nearMissLib?.describeDuplicateSpans(fileContent, relDisplay, firstMatches, absPath) ?? null
        return spans === null ? head : `${head}\n${spans}`
      }
    }

    if (isNotFound) {
      const normOld = oldString.replace(/\r\n/g, '\n')
      const normFile = fileContent.replace(/\r\n/g, '\n')
      if (normFile.includes(normOld)) {
        return `[token-goat] Edit failed: string not found in ${relDisplay}, but matches with normalized line endings. Check CRLF vs LF line endings or whitespace.`
      }

      const nearMiss = nearMissLib?.findNearMiss(fileContent, oldString) ?? null
      const nearAdvice = nearMiss === null ? null : nearMissLib?.describeNearMiss(fileContent, relDisplay, nearMiss, absPath) ?? null
      if (nearAdvice !== null) return nearAdvice

      const similarLines = similarLineNumbers(fileContent, oldString)
      if (similarLines.length > 0) {
        const spans = nearMissLib?.describeSimilarSpans(fileContent, relDisplay, similarLines, countLines(oldString), absPath) ?? null
        const found = `[token-goat] Edit failed: string not found in ${relDisplay}. A similar line was found on line ${similarLines.join(', ')}`
        return spans === null ? `${found} — view that range to copy exact text.` : `${found}.\n${spans}`
      }

      return `[token-goat] Edit failed: string not found in ${relDisplay}. View the target lines to copy the exact current content and indentation.`
    }
  } catch {
    // Non-fatal if file reading or parsing fails
  }

  return null
}

/** The context answer for an edit diagnostic. Only a near-miss diagnostic (edit_near_miss.ts) is logged as a hint: the older advice carries no new information the hint ledger could judge. */
function editAdviceOutput(event: HookEvent, text: string): HookOutput {
  const out = contextOutput(text)
  return nearMissLib?.isNearMissAdvice(text) === true ? applyHintTracking(event, out, uncorrelatedHint('edit_near_miss')) : out
}

/** The repeat notice as a tracked hint, silent during hints.quiet_hours: the rule quietContextOutput (hooks_read.ts) applies to every advisory. The ledger already holds the signature, so a quiet repeat is not announced again once the window closes. */
function repeatAdviceOutput(event: HookEvent, toolName: string | undefined): HookOutput {
  if (isWithinQuietHours(loadConfig().hints.quiet_hours)) return passOutput()
  return applyHintTracking(event, contextOutput(repeatFailureNotice(toolName)), uncorrelatedHint('repeat_failure'))
}

/** Reasons a failed Bash command opens no recovery pair, beyond {@link REPEAT_NOTICE_EXEMPT}: a syntax error or a blocked sleep is fixed by rewriting the command, so the fix is a different C rather than something run in between. */
const RECOVERY_SKIPPED: ReadonlySet<string> = new Set(['shell_syntax_error', 'sleep_blocked'])

/** What a failed call needs from the modules {@link postToolUseFailureWithExtras} loads on demand. */
interface ExtrasRequest {
  readonly toolName: string | undefined
  readonly errorText: string
}

interface AdviceSlot {
  lines: string[]
  recovery: (ExtrasRequest & { command: string }) | null
  pathMiss: ExtrasRequest | null
}

function newSlot(): AdviceSlot {
  return { lines: [], recovery: null, pathMiss: null }
}

function withExtraLines(base: HookOutput, lines: readonly string[]): HookOutput {
  if (lines.length === 0) return base
  const extra = lines.join('\n')
  if (base.hookType === 'context') return contextOutput([base.context, extra].join('\n'), base.correlators)
  return base.hookType === 'pass' ? contextOutput(extra) : base
}

/** The failure handler's answer without the two lines that need a module of their own: the failed-command recovery line (recovery_pairs.ts) and the missing-path suggestion (path_miss.ts). {@link postToolUseFailureWithExtras}, the registered handler, adds both. */
export function postToolUseFailureHandler(event: HookEvent, now: number = Date.now()): HookOutput {
  return adviseOnFailure(event, newSlot(), now)
}

/** {@link postToolUseFailureHandler} plus the recovery line and the missing-path suggestion, each appended to whatever it says. {@link adviseOnFailure}, which knows the classification, records what each needs in `slot`; the modules are imported here only when asked for, because recovery_pairs.ts and path_miss.ts (with the index reader under it) would otherwise be parsed by the hook entry on every tool call. */
export async function postToolUseFailureWithExtras(event: HookEvent, now: number = Date.now()): Promise<HookOutput> {
  const slot = newSlot()
  const toolName = getToolName(event)
  if (toolName !== undefined && /^(edit|multiedit|str_replace_editor)$/i.test(toolName)) await loadNearMiss()
  const base = adviseOnFailure(event, slot, now)
  try {
    if (slot.recovery !== null) {
      const { recoveryAfterFailure } = await import('./recovery_pairs.js')
      const recovery = recoveryAfterFailure(event, { command: slot.recovery.command, errorText: slot.recovery.errorText })
      if (recovery !== null) slot.lines.push(recovery)
    }
    if (slot.pathMiss !== null) {
      const { pathMissAfterFailure } = await import('./path_miss.js')
      const pathMiss = pathMissAfterFailure(event, slot.pathMiss)
      if (pathMiss !== null) slot.lines.push(pathMiss)
    }
  } catch {
    // The two lines are extras; a failure to produce one leaves the advice already computed.
  }
  return withExtraLines(base, slot.lines)
}

/** A failed Read delivered no text, so the read the pre-hook booked for it is taken back: a later ranged read is not refused as already served. */
function unbookFailedRead(event: HookEvent): void {
  if (!isReadEvent(event)) return
  const filePath = getReadTarget(event)
  if (filePath === undefined) return
  unrecordFailedRead(filePath, toolUseIdOf(event))
}

/** A failed shell command showed the model no lines, so any line range the pre-hook recorded for it comes back out, as for a persisted output. */
function unbookFailedBashRange(event: HookEvent): void {
  // The tools src/hooks_bash.ts books a range read for: it registers its pre hook for these two names.
  const toolName = getToolName(event)
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return
  const command = getToolInput(event)['command']
  if (typeof command !== 'string') return
  const cwd = getCwd(event) ?? null
  const { rawCmd, cmd } = resolveBashCall(command, cwd)
  forgetPersistedLineRangeReads(rawCmd, cmd, cwd)
}

/** The host refused an edit because its own Read tool never showed the file, so lines other surfaces booked do not count: forget them, or the Read the advice names is refused as already read. */
function failedEditPath(event: HookEvent): string | undefined {
  const fallbackPath = ['path', 'TargetFile'].map((key) => event.toolInput[key]).find((value): value is string => typeof value === 'string' && value !== '')
  return getFilePath(event) ?? (fallbackPath === undefined ? undefined : resolveEventPath(event, fallbackPath))
}

function forgetBookedReads(event: HookEvent): void {
  const filePath = failedEditPath(event)
  if (filePath) forgetFileReads(filePath)
}

/** What tells one failed edit from another when there is edit advice to give: the error text can name no file (Copilot CLI's multiple-match error does not), so a second failed edit elsewhere shared the first one's signature and was answered with silence. A digest of the path and the old strings, joined to the signature; empty when there is no advice, so every other failure keeps its signature. */
function editSignatureSuffix(event: HookEvent, editDiagnostic: string | null): string {
  if (editDiagnostic === null) return ''
  const fallbackPath = ['path', 'TargetFile'].map((key) => event.toolInput[key]).find((value): value is string => typeof value === 'string' && value !== '')
  const filePath = getFilePath(event) ?? fallbackPath ?? ''
  return ` :: edit ${createHash('sha256').update(JSON.stringify([filePath, editOldStrings(event)])).digest('hex').slice(0, 16)}`
}

function adviseOnFailure(event: HookEvent, slot: AdviceSlot, now: number): HookOutput {
  try {
    unbookFailedRead(event)
    unbookFailedBashRange(event)
    const errorText = extractFailureText(event.raw)
    if (errorText === '') return passOutput()

    const toolName = getToolName(event)
    const executed = getToolInput(event)['command']
    // A command the pre-hook rewrote into a `token-goat compress` wrapper arrives here as that wrapper, so classify the command inside it: otherwise every wrapped grep that found nothing reads as an unknown failure.
    const command = typeof executed === 'string' ? (unwrapCompressCommand(executed) ?? executed) : executed
    const verdict = classifyToolError(toolName, errorText, { isInterrupt: event.raw['is_interrupt'] === true, ...(typeof command === 'string' ? { command } : {}) })
    recordStat('tool_failure', 0, 0, undefined, `tool=${(toolName ?? 'unknown').replace(/\s+/g, '_')} class=${verdict.kind} reason=${verdict.reason}`)
    if (verdict.reason === 'file_not_read_yet') forgetBookedReads(event)
    // The Read the model needs next must pass every refusal that rests on earlier reads: the file on disk is not what it holds.
    if (verdict.reason === 'file_not_read_yet' || verdict.reason === 'file_modified_since_read') {
      const stalePath = failedEditPath(event)
      if (stalePath) markStaleEditRepair(stalePath)
    }
    // Only a `search_no_match` can produce a line here, and that reason is exempt below, so the brake never competes with the repeat notice.
    const streakLine = callStreakAfterFailure(event, verdict.reason, now)
    if (toolName === 'Bash' && typeof command === 'string' && event.raw['is_interrupt'] !== true && !REPEAT_NOTICE_EXEMPT.has(verdict.reason) && !RECOVERY_SKIPPED.has(verdict.reason)) {
      slot.recovery = { toolName, errorText, command }
    }
    if (verdict.reason === 'path_not_found' && event.raw['is_interrupt'] !== true) {
      slot.pathMiss = { toolName, errorText }
    }
    if (REPEAT_NOTICE_EXEMPT.has(verdict.reason)) return streakLine ?? passOutput()

    if (!event.sessionId) return passOutput()
    // One ledger per agent: a subagent's first failure is not a repeat of the parent's.
    const target = ledgerPath(sessionStateKey(event))
    if (target === null) return passOutput()
    const missingPath = verdict.reason === 'path_not_found' ? getFilePath(event) : undefined

    // Redact before the signature is derived, not after: this signature is the object the ledger persists to disk (writeLedger below), and a tool failure's error text is externally sourced (shell stderr, an MCP tool's own error, a fetch failure) and can carry a credential the failing call happened to echo back. Then kept only as a digest: redaction knows credential shapes, not an argument the shell printed back, so the text itself never reaches the ledger.
    const editDiagnostic = diagnoseEditFailure(event, errorText)
    const signature = createHash('sha256').update(failureSignature(toolName, redactSecrets(errorText).text, missingPath) + editSignatureSuffix(event, editDiagnostic)).digest('hex')
    const ledger = readLedger(target)
    const priorState = ledger.seen[signature]

    const sqlDiagnostic = diagnoseSqlFailure(event, errorText)

    if (priorState === undefined) {
      // First time this exact failure has been seen: record it.
      ledger.seen[signature] = false
      ledger.order.push(signature)
      while (ledger.order.length > MAX_TRACKED_FAILURES) {
        const evicted = ledger.order.shift()
        if (evicted !== undefined) delete ledger.seen[evicted]
      }
      writeLedger(target, ledger)

      // If this is an actionable edit failure (e.g. multiple matches or not found), advise immediately on the first occurrence so the agent does not enter a blind retry loop.
      if (editDiagnostic !== null) {
        ledger.seen[signature] = true
        writeLedger(target, ledger)
        return editAdviceOutput(event, editDiagnostic)
      }

      // If this is an actionable SQL column/table error, advise immediately with valid schema.
      if (sqlDiagnostic !== null) {
        ledger.seen[signature] = true
        writeLedger(target, ledger)
        return contextOutput(sqlDiagnostic)
      }

      return passOutput()
    }

    if (priorState) return passOutput() // Already advised once; repeating it just costs tokens.

    ledger.seen[signature] = true
    writeLedger(target, ledger)

    if (editDiagnostic !== null) {
      return editAdviceOutput(event, editDiagnostic)
    }

    if (sqlDiagnostic !== null) {
      return contextOutput(sqlDiagnostic)
    }

    return repeatAdviceOutput(event, toolName)
  } catch {
    return passOutput()
  }
}

/** The status line Claude Code puts first in a failed shell call's `error` (https://code.claude.com/docs/en/hooks.md, PostToolUseFailure input), or 1 when there is none, since a call that reached this event did not succeed and a script can write before it fails. */
function failedShellExitCode(raw: Record<string, unknown>): number {
  const match = /^Exit code (-?\d+)/.exec(extractFailureText(raw))
  const code = match === null ? 1 : Number(match[1])
  return code === 0 ? 1 : code
}

/** A failed Bash or PowerShell call goes through the same shell-write pass a successful one does (postBashHandler), since a script that wrote files and then exited non-zero reaches only this event on Claude Code. Always passes: it only queues. */
export async function shellWriteAfterFailureHandler(event: HookEvent): Promise<HookOutput> {
  try {
    const reported = extractCommand(event)
    if (reported === undefined) return passOutput()
    const toolUseId = event.raw['tool_use_id']
    const startCwd = (typeof toolUseId === 'string' && toolUseId !== '' ? takeBashStartCwd(toolUseId) : null) ?? getCwd(event) ?? null
    const { rawCmd, cmd, runDir } = resolveBashCall(reported, startCwd)
    await enqueueNonHeadMovingRewrites(cmd, writeScopeFor(rawCmd, runDir ?? process.cwd(), startCwd ?? process.cwd()), failedShellExitCode(event.raw), shellOfEvent(event))
  } catch {
    // A queueing failure must never turn a tool failure into a hook failure.
  }
  return passOutput()
}
