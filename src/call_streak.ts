/** Call-streak advisories: the two hints that judge a run of tool calls rather than one call. The batch hint notices read-only calls (Read, Grep, Glob, and Bash searches and file reads) going out one assistant turn at a time when they could have gone out together, and the search brake notices consecutive searches that each found nothing. Both are decided from one per-(sub)agent sidecar and both add tokens, so each speaks at most once per streak and at most a few times per session. relay.ts feeds every pre/post tool event through {@link applyCallStreak} after the handlers have answered, the one place that sees the final output: a denied call is skipped outright, and a line only ever joins a `pass` or `context` answer, never a rewrite. A failed call reaches this module from hooks_tool_failure.ts ({@link callStreakAfterFailure}), which has already classified it. Both hints are scored here rather than by hint_stats.ts's correlator window, because what they ask for is a pattern of calls: the batch hint counts as acted on when the first later turn that makes read-only calls makes at least two of them together, the brake when the next search from a later turn is `token-goat answer` or `token-goat semantic`. */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { splitShellSegments, stripLeadingAssignments } from './bash_extractors.js'
import { applyHintTracking, settleSelfScoredHints, uncorrelatedHint, type HintCategory } from './hint_stats.js'
import { canQuoteArg, quotedArg } from './hint_suggestion_guard.js'
import { sessionStateKey, type HookEvent } from './hook_registry.js'
import { extractCommand, PIPELINE_PASSTHROUGH_HEADS, pureFileReadPath, shellOfEvent, stripCommandPrefix, unwrapCompressCommand } from './hooks_bash_commands.js'
import { adviceOutput, contextOutput, estimateResultCount, extractToolResponseField, OUTPUT_FIRST_TOOL_RESPONSE_KEYS, structuredResultCount } from './hooks_common.js'
import { displaySafePath } from './paths.js'
import { sessionSidecarPath } from './session_store.js'
import { recordStat } from './stats.js'
import { SEARCH_COMMAND_RE } from './tool_error_class.js'
import type { HookOutput } from './types.js'
import { ensureDirSync } from './util.js'

/** A read-only call whose PreToolUse arrives more than this long after the previous read-only call's PostToolUse was sent in a later assistant turn, so the model waited for that result before asking. Captured on Claude Code 2.1.281: three Greps issued in one message ran pre,post,pre,post with 4 ms and 186 ms between one call's post and the next call's pre, while the next message's pre came 2,442 ms after the previous post (Haiku); the median gap between serial calls across 3,688 local transcripts is 11.1 s. One second sits five times above the slowest same-message gap and below the fastest cross-turn one. */
export const SERIAL_GAP_MS = 1_000

/** Consecutive serial read-only calls before the batch hint speaks. Two in a row are often a real dependency (read a file, then read what it names); the third is where a run stops looking like one. Measured over the same transcripts: 1,082 serial runs of 2+ read-only calls covered 2,927 calls, about 1,845 avoidable round trips. */
export const SERIAL_READS_BEFORE_HINT = 3

/** Consecutive zero-hit searches before the brake speaks: one empty search is ordinary, three in a row is a loop guessing at literals. */
export const ZERO_HIT_SEARCHES_BEFORE_BRAKE = 3

/** Batch hints per agent per session. The line costs about 30 tokens; a second showing covers a model that has since lost the first to a long turn or a compaction, and hint-stats scores the category so this can be tuned from its acted-on rate. */
export const MAX_BATCH_HINTS_PER_SESSION = 2

/** Search brakes per agent per session, on the same reasoning as {@link MAX_BATCH_HINTS_PER_SESSION}. */
export const MAX_SEARCH_BRAKES_PER_SESSION = 2

/** Poll hints shown per session: the second look in a row at one log-like file (see pollLook). */
export const MAX_POLL_HINTS_PER_SESSION = 2

/** How long a read-only pre may stay in flight with no post before it is treated as lost (a crashed or cancelled call). Generous on purpose: a false expiry counts a still-running call as serial and can speak a hint it should not, while a late one only withholds a hint. */
export const IN_FLIGHT_EXPIRY_MS = 600_000

const STREAK_SUFFIX = '.call-streak'

/** token-goat's own search subcommands. The census behind the constants above predates `search`, which is listed here by hand. */
const TG_SEARCH_RE = /^(?:token-goat|tg)\s+(?:answer|semantic|symbol|refs|locate|search)\b/

/** The two searches the brake points at: search by meaning rather than by literal. */
const TG_MEANING_SEARCH_RE = /^(?:token-goat|tg)\s+(?:answer|semantic)\b/

/** token-goat's surgical reads. */
const TG_READ_RE = /^(?:token-goat|tg)\s+(?:read|section|outline|skeleton|brief)\b/

/** echo and printf stages: neutral inside a chain, and a chain of only these is not a read. */
const NEUTRAL_STAGE_RE = /^(?:echo|printf)\b/

/** git show, log, diff and status looks. */
const GIT_READ_STAGE_RE = /^git\s+(?:show|log|diff|status)\b/

/** A diff option that writes its output to a file. */
const GIT_OUTPUT_OPTION_RE = /\s--output(?:=|\s|$)/

/** An output redirection that writes a file; `2>&1` and `>/dev/null` do not. Deliberately loose, so a `>` inside a quoted pattern also disqualifies a command: that only costs a hint, never invents one. */
const WRITE_REDIRECT_RE = /\d?>>?(?!\s*(?:&\d|\/dev\/null\b))/

/** A command or process substitution runs its inner command, so a command holding one is never read-only. */
const SUBSTITUTION_RE = /\$\(|`|<\(|>\(/

/** Where a pending acted-on verdict for the batch hint stands: waiting for the first read-only call of a later turn, or for the call after it. */
type BatchVerdict = 'none' | 'next_turn' | 'second_call'

/** Whether a read-only pre is awaiting its post. */
type CallPhase = 'idle' | 'in_flight'

interface StreakState {
  /** The harness's `prompt_id` the counters belong to; a new user prompt starts every streak over. */
  promptId: string
  /** Unix ms of the latest read-only call's post (or failure), 0 when none since the last break. */
  lastReadPostAt: number
  /** `in_flight` once a read-only pre was seen and its post has not arrived. A pre that finds one in flight is treated as batched: calls run concurrently, or an async-detached post (shim_common.ts) has not written yet. An `in_flight` older than {@link IN_FLIGHT_EXPIRY_MS} is lost, not running. */
  phase: CallPhase
  /** Unix ms of the pre that set `phase` to `in_flight`, 0 when idle. */
  phaseAt: number
  serialRun: number
  batchShownInRun: boolean
  batchShown: number
  batchVerdict: BatchVerdict
  zeroHits: number
  brakeShownInRun: boolean
  brakeShown: number
  /** A shown brake awaits the next search from a later turn. */
  brakeVerdict: boolean
  /** The file the last read-only call looked at when it was a poll target, '' when none. */
  pollTarget: string
  /** Looks in a row at `pollTarget`, with no other call between. */
  pollRun: number
  /** Poll hints shown this session. */
  pollShown: number
}

function freshState(): StreakState {
  return { promptId: '', lastReadPostAt: 0, phase: 'idle', phaseAt: 0, serialRun: 0, batchShownInRun: false, batchShown: 0, batchVerdict: 'none', zeroHits: 0, brakeShownInRun: false, brakeShown: 0, brakeVerdict: false, pollTarget: '', pollRun: 0, pollShown: 0 }
}

function readState(target: string): StreakState {
  const state = freshState()
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return state
    const p = parsed as Record<string, unknown>
    for (const key of Object.keys(state) as (keyof StreakState)[]) {
      if (typeof p[key] === typeof state[key]) (state as unknown as Record<string, unknown>)[key] = p[key]
    }
    if (!['none', 'next_turn', 'second_call'].includes(state.batchVerdict)) state.batchVerdict = 'none'
    if (!['idle', 'in_flight'].includes(state.phase)) Object.assign(state, { phase: 'idle', phaseAt: 0 })
  } catch {
    // Missing, unreadable or corrupt: a fresh state, which is the silent direction.
  }
  return state
}

function writeState(target: string, state: StreakState): void {
  try {
    ensureDirSync(dirname(target))
    writeFileSync(target, JSON.stringify(state), 'utf8')
  } catch {
    // Best-effort: a state that cannot be stored forgets its streak, which can only withhold a hint.
  }
}

interface CallKind {
  readonly readOnly: boolean
  readonly search: boolean
  /** A `token-goat answer` or `token-goat semantic` call: what the brake asks for. */
  readonly meaningSearch: boolean
  /** The log-like file a lone read-only stage polls, with its grep text (see pollTargetOf), or null. */
  readonly pollTarget: PollLook | null
}

const MUTATING: CallKind = { readOnly: false, search: false, meaningSearch: false, pollTarget: null }

function isPassThroughStage(stage: string): boolean {
  const head = (stage.split(/\s/, 1)[0] ?? '').replace(/^.*[/\\]/, '')
  return head !== 'tee' && PIPELINE_PASSTHROUGH_HEADS.has(head)
}

// fd exec flags: --exec, --exec-batch, or a dash cluster of fd short letters holding x or X (fails closed).
const LISTING_STAGE_RE = /^(?:ls|wc|fd)(?=\s|$)/
const FD_EXEC_FLAG_RE = /^(?:--exec(?:-batch)?(?:=.*)?|-[HIusigFalLp0dEteScjqChV]*[xX][HIusigFalLp0dEteScjqChV]*(?:=.*)?)$/

function isListingStage(stage: string): boolean {
  const execFlag = /^fd\b/.test(stage) && stage.split(/\s+/).some((token) => FD_EXEC_FLAG_RE.test(token.replace(/["']/g, '')))
  return LISTING_STAGE_RE.test(stage) && !execFlag
}

// sed -n with one print range and only file operands after it: no -i, no w command, no flag after the script.
const SED_PRINT_STAGE_RE = /^sed\s+-n\s+(?:'[\d,$p]+'|"[\d,$p]+"|[\d,$]+p)(?:\s+[^\s-]\S*)*$/

function isReadOnlyStage(stage: string): boolean {
  return SEARCH_COMMAND_RE.test(stage) || TG_SEARCH_RE.test(stage) || TG_READ_RE.test(stage) || isPassThroughStage(stage) || isListingStage(stage) || SED_PRINT_STAGE_RE.test(stage) || (GIT_READ_STAGE_RE.test(stage) && !GIT_OUTPUT_OPTION_RE.test(stage))
}

/** Read-only: a read, a search, a token-goat read, ls/wc/fd, git show/log/diff/status, or a chain of those. A `poll_only` scope (the PowerShell tool) counts just a lone log look as read-only; every other command stays mutating. */
function bashCallKind(event: HookEvent, scope: 'any' | 'poll_only'): CallKind {
  const raw = extractCommand(event)
  if (raw === undefined) return MUTATING
  const cmd = stripCommandPrefix(unwrapCompressCommand(raw) ?? raw)
  const shell = shellOfEvent(event)
  const stages = splitShellSegments(cmd, shell).map((s) => stripLeadingAssignments(s.trim())).filter((s) => s !== '')
  if (stages.length === 0 || stages.some((s) => WRITE_REDIRECT_RE.test(s)) || SUBSTITUTION_RE.test(cmd)) return MUTATING
  const searches = stages.filter((s) => SEARCH_COMMAND_RE.test(s) || TG_SEARCH_RE.test(s))
  const reads = stages.filter((s) => !NEUTRAL_STAGE_RE.test(s))
  // A PowerShell look trimmed by a Select-Object -Last or -First pipe is one look; the pipe's second stage is not read.
  const trimmed = shell === 'powershell' ? PS_TRIMMED_LOOK_RE.exec(cmd) : null
  const pollTarget = trimmed !== null ? pollTargetOf(trimmed[1] ?? '', shell) : stages.length === 1 ? pollTargetOf(stages[0] ?? '', shell) : null
  const readOnly = pollTarget !== null || pureFileReadPath(cmd) !== null || (reads.length > 0 && reads.every(isReadOnlyStage))
  if (!readOnly) return MUTATING
  if (scope === 'poll_only' && pollTarget === null) return MUTATING
  return { readOnly, search: searches.length > 0, meaningSearch: TG_MEANING_SEARCH_RE.test(stages[0] ?? ''), pollTarget }
}

function callKind(event: HookEvent): CallKind {
  switch (event.toolName) {
    case 'Read':
      return { readOnly: true, search: false, meaningSearch: false, pollTarget: null }
    case 'Grep':
    case 'Glob':
      return { readOnly: true, search: true, meaningSearch: false, pollTarget: null }
    case 'Bash':
      return bashCallKind(event, 'any')
    case 'PowerShell':
      return bashCallKind(event, 'poll_only')
    default:
      return MUTATING
  }
}

/** How many results a successful search returned, or null when the response says nothing either way. A Bash search that reached the ordinary post event exited 0 (Claude Code sends a non-zero exit to PostToolUseFailure instead), so only an empty output counts as nothing found there: a pipeline such as `rg x | head` exits 0 on no match. */
function searchResultCount(event: HookEvent): number | null {
  const structured = structuredResultCount(event.raw)
  if (structured !== null) return structured
  const text = extractToolResponseField(event.raw, OUTPUT_FIRST_TOOL_RESPONSE_KEYS)
  if (event.toolName === 'Bash') return text.trim() === '' ? 0 : 1
  return text === '' ? null : estimateResultCount(text)
}

function batchHintText(run: number): string {
  return `[token-goat] ${run} reads/searches in a row each waited a full turn. Issue independent reads and searches together in one message.`
}

function searchBrakeText(misses: number): string {
  return `[token-goat] ${misses} searches in a row found nothing. Search by meaning instead of guessing literals: \`token-goat answer "<question>"\` or \`token-goat semantic "<description>"\`.`
}

/** Emit one line through the hint ledger (which may suppress it), returning the text actually shown or null. The row's correlator is this agent's key, the one {@link settleSelfScoredHints} matches, since a subagent shares its parent's session_id. */
function trackedLine(event: HookEvent, category: HintCategory, text: string): string | null {
  const out = applyHintTracking(event, adviceOutput(text, [sessionStateKey(event)]), uncorrelatedHint(category))
  if (out.hookType !== 'context') return null
  recordStat('session_hint', 0, 0)
  return out.context
}

// A backslash is an escape in a POSIX shell, so only a PowerShell word may carry one (a Windows path is a plain character there).
const PLAIN_WORD_RE = /^[\w./:@+-]+$/
const PLAIN_POWERSHELL_WORD_RE = /^[\w./:@+\\-]+$/
const GREP_LOOK_RE = /^grep\s+((?:-[ivncxwEFH]+\s+)*)(\S+)\s+(\S+)$/
const WC_LOOK_RE = /^wc\s+(?:-[lwcm]+\s+)*(\S+)$/
const LOG_NAME_RE = /[.](?:log|out|err|output)$/i
const TXT_NAME_RE = /[.](?:txt|jsonl)$/i
const TASK_DIR_RE = /(?:^|\/)(?:tmp|temp|tasks?|logs?)\//i
/** Text that `wait --for` matches the way grep matches it: plain word characters, no leading dash. */
const LITERAL_TEXT_RE = /^[\w/:@][\w/:@-]*$/

/** A log-like file: .log, .out, .err or .output anywhere; .txt or .jsonl under a temp, task or logs folder. */
function isLogLikePath(path: string): boolean {
  const normal = path.replace(/\\/g, '/')
  return LOG_NAME_RE.test(normal) || (TXT_NAME_RE.test(normal) && TASK_DIR_RE.test(normal))
}

/** A file one look reads, with the grep text that `wait --for` matches the same way, or null. */
interface PollLook {
  file: string
  text: string | null
}

/** The file a plain `grep PATTERN FILE` or `wc FILE` stage reads; null for any other shape. */
function plainLookOf(stage: string, shell: 'posix' | 'powershell'): PollLook | null {
  const word = shell === 'powershell' ? PLAIN_POWERSHELL_WORD_RE : PLAIN_WORD_RE
  const grep = GREP_LOOK_RE.exec(stage)
  if (grep !== null) {
    const [, flags = '', pattern = '', file = ''] = grep
    if (!word.test(pattern) || !word.test(file)) return null
    return { file, text: LITERAL_TEXT_RE.test(pattern) && !/[ivxw]/.test(flags) ? pattern : null }
  }
  const file = WC_LOOK_RE.exec(stage)?.[1]
  return file !== undefined && word.test(file) ? { file, text: null } : null
}

const PLAIN_READ_LOOK_RE = /^(tail|head|cat|sed)(?:\s+-n\s*\d+|\s+-\d+|\s+-n\s+'?\d+(?:,\d+)?p'?)?\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+2>(?:&1|\/dev\/null))?$/

/** The file a plain `tail`, `head`, `cat` or `sed -n` stage reads; null for any other shape. */
function plainReadLookOf(stage: string): PollLook | null {
  const m = PLAIN_READ_LOOK_RE.exec(stage)
  const file = m === null ? null : (m[2] ?? m[3] ?? m[4] ?? null)
  return file === null ? null : { file, text: null }
}

const PS_READ_VERB_RE = /^(?:get-content|gc|cat|type)$/i
const PS_SEARCH_VERB_RE = /^(?:select-string|sls)$/i
const PS_SWITCH_TOKEN_RE = /^-([a-z]+)$/i
const PS_COUNT_TOKEN_RE = /^\d+$/
// A pipe into `Select-Object -Last N` or `-First N` only trims a look's lines, so the look stays one look; a first stage holding a line break or a statement separator is not one stage.
const PS_TRIMMED_LOOK_RE = /^([^|;&<>$(){}`\r\n]+)\|\s*(?:select-object|select)\s+-(?:last|first)\s+\d+$/i

/** The log-like file a lone stage polls, with its grep text when it has one; null otherwise. A PowerShell Get-Content or Select-String stage is read token by token: a value is a plain word or a quoted one with no `$`, backtick or inner quote, and a switch is one the cmdlet takes. */
function pollTargetOf(stage: string, shell: 'posix' | 'powershell'): PollLook | null {
  // A carriage return or line feed ends a statement in both shells, so a stage that holds one is more than one stage.
  if (/[\r\n]/.test(stage)) return null
  const verb = stage.split(/\s/, 1)[0] ?? ''
  if (shell !== 'powershell' || !(PS_READ_VERB_RE.test(verb) || PS_SEARCH_VERB_RE.test(verb))) {
    const look = verb === 'grep' || verb === 'wc' ? plainLookOf(stage, shell) : plainReadLookOf(stage)
    return look !== null && isLogLikePath(look.file) ? look : null
  }
  const search = PS_SEARCH_VERB_RE.test(verb)
  const required = search ? ['pattern', 'path'] : ['path']
  const valued = search ? ['pattern', 'path', 'literalpath'] : ['path', 'literalpath']
  const counted = search ? [] : ['tail', 'last', 'totalcount', 'head', 'first']
  const flagged = search ? ['simplematch', 'quiet'] : ['raw']
  const values = new Map<string, string>()
  const take = (slot: string, token: string | undefined): boolean => {
    const word = token ?? ''
    const quoted = /^(["'])(.*)\1$/.exec(word)
    const [, quote = '', body = ''] = quoted ?? []
    const value = quoted === null ? (PLAIN_POWERSHELL_WORD_RE.test(word) ? word : null) : body !== '' && !body.includes(quote) && (quote === "'" || !/[$`]/.test(body)) ? body : null
    if (value === null || values.has(slot)) return false
    values.set(slot, value)
    return true
  }
  const [, ...args] = stage.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? ''
    const switchName = PS_SWITCH_TOKEN_RE.exec(token)?.[1]?.toLowerCase()
    if (switchName === undefined) {
      const slot = required.find((name) => !values.has(name))
      if (slot === undefined || !take(slot, token)) return null
    } else if (valued.includes(switchName)) {
      i++
      if (!take(switchName === 'pattern' ? 'pattern' : 'path', args[i])) return null
    } else if (counted.includes(switchName)) {
      i++
      if (!PS_COUNT_TOKEN_RE.test(args[i] ?? '')) return null
    } else if (!flagged.includes(switchName)) {
      return null
    }
  }
  const file = values.get('path')
  return file !== undefined && required.every((name) => values.has(name)) && isLogLikePath(file) ? { file, text: null } : null
}

/** Counts looks at one file in a row; the second gets the wait hint, up to the session cap. */
function pollLook(event: HookEvent, state: StreakState, look: PollLook | null, canSpeak: boolean): string | null {
  const target = look?.file ?? null
  if (target === null) {
    state.pollTarget = ''
    state.pollRun = 0
    return null
  }
  state.pollRun = target === state.pollTarget ? state.pollRun + 1 : 1
  state.pollTarget = target
  const text = look?.text ?? null
  if (state.pollRun !== 2 || state.pollShown >= MAX_POLL_HINTS_PER_SESSION || !canSpeak || !canQuoteArg(target)) return null
  if (text !== null && !canQuoteArg(text)) return null
  // Without the look's own grep text, wait with no --for: it settles once the file stops changing.
  const line = trackedLine(event, 'wait_poll', text === null
    ? `[token-goat] Second look at ${displaySafePath(target)}. Wait once instead, which ends when the file stops changing (or add --for <text> to wait for a line): token-goat wait ${quotedArg(target)} --max 110`
    : `[token-goat] Second look at ${displaySafePath(target)}. Wait once instead: token-goat wait ${quotedArg(target)} --for ${quotedArg(text)} --max 110`)
  if (line !== null) state.pollShown += 1
  return line
}

/** A mutating call, or a new user prompt: whatever came next may depend on it, so both streaks start over. */
function breakStreaks(event: HookEvent, state: StreakState): void {
  if (state.batchVerdict === 'second_call') {
    // The first turn after the hint made one read-only call and moved on.
    settleSelfScoredHints('read_batch', event, false)
    state.batchVerdict = 'none'
  }
  Object.assign(state, { lastReadPostAt: 0, phase: 'idle', phaseAt: 0, serialRun: 0, batchShownInRun: false, zeroHits: 0, brakeShownInRun: false, pollTarget: '', pollRun: 0 })
}

function onReadOnlyPre(event: HookEvent, state: StreakState, kind: CallKind, now: number, canSpeak: boolean): string | null {
  const inFlight = state.phase === 'in_flight' && now - state.phaseAt <= IN_FLIGHT_EXPIRY_MS
  const serial = !inFlight && (state.lastReadPostAt === 0 || now - state.lastReadPostAt > SERIAL_GAP_MS)
  Object.assign(state, { phase: 'in_flight', phaseAt: now })
  // Verdicts first, judged only on calls from a turn after the one the line was attached to: a call batched with that one was issued before the model could have read it.
  if (state.batchVerdict === 'second_call') {
    settleSelfScoredHints('read_batch', event, !serial)
    state.batchVerdict = 'none'
  } else if (state.batchVerdict === 'next_turn' && serial) {
    state.batchVerdict = 'second_call'
  }
  if (state.brakeVerdict && kind.search && serial) {
    settleSelfScoredHints('search_brake', event, kind.meaningSearch)
    state.brakeVerdict = false
  }
  if (!serial) {
    state.serialRun = 0
    state.batchShownInRun = false
    return null
  }
  state.serialRun += 1
  if (state.serialRun < SERIAL_READS_BEFORE_HINT || state.batchShownInRun || state.batchShown >= MAX_BATCH_HINTS_PER_SESSION || !canSpeak) return null
  state.batchShownInRun = true
  const line = trackedLine(event, 'read_batch', batchHintText(state.serialRun))
  if (line === null) return null
  state.batchShown += 1
  state.batchVerdict = 'next_turn'
  return line
}

function onSearchMiss(event: HookEvent, state: StreakState, canSpeak: boolean): string | null {
  state.zeroHits += 1
  if (state.zeroHits < ZERO_HIT_SEARCHES_BEFORE_BRAKE || state.brakeShownInRun || state.brakeShown >= MAX_SEARCH_BRAKES_PER_SESSION || !canSpeak) return null
  state.brakeShownInRun = true
  const line = trackedLine(event, 'search_brake', searchBrakeText(state.zeroHits))
  if (line === null) return null
  state.brakeShown += 1
  state.brakeVerdict = true
  return line
}

function onReadOnlyPost(event: HookEvent, state: StreakState, kind: CallKind, now: number, canSpeak: boolean): string | null {
  Object.assign(state, { phase: 'idle', phaseAt: 0 })
  state.lastReadPostAt = now
  if (!kind.search) return null
  const count = searchResultCount(event)
  if (count === null) return null
  if (count === 0) return onSearchMiss(event, state, canSpeak)
  state.zeroHits = 0
  state.brakeShownInRun = false
  return null
}

/** Load this agent's streak state, let `update` advance it, and store it only if it changed. */
function withStreakState(event: HookEvent, update: (state: StreakState) => string | null): string | null {
  if (!event.sessionId) return null
  const target = sessionSidecarPath(sessionStateKey(event), STREAK_SUFFIX)
  if (target === null) return null
  const state = readState(target)
  const before = JSON.stringify(state)
  const promptId = event.raw['prompt_id']
  if (typeof promptId === 'string' && promptId !== state.promptId) {
    breakStreaks(event, state)
    // A new prompt is a different task, so its first calls say nothing about a hint shown in the last one: close any verdict still open as unobservable, which hint-stats leaves out of efficacy instead of scoring it as ignored.
    if (state.batchVerdict !== 'none') settleSelfScoredHints('read_batch', event, null)
    if (state.brakeVerdict) settleSelfScoredHints('search_brake', event, null)
    state.batchVerdict = 'none'
    state.brakeVerdict = false
    state.promptId = promptId
  }
  const line = update(state)
  if (JSON.stringify(state) !== before) writeState(target, state)
  return line
}

/** Advance the streaks with one pre/post tool event and return `output`, with at most one streak line appended. `now` is when the hook process started handling the event, taken before the handlers ran so their own time never stretches a gap. */
export function applyCallStreak(event: HookEvent, output: HookOutput, now: number): HookOutput {
  if (event.eventName !== 'pre_tool_use' && event.eventName !== 'post_tool_use') return output
  // A refused call never ran: it is neither part of a streak nor somewhere to speak.
  if (output.hookType === 'deny') return output
  try {
    const canSpeak = output.hookType === 'pass' || output.hookType === 'context'
    const kind = callKind(event)
    const line = withStreakState(event, (state) => {
      if (!kind.readOnly) {
        breakStreaks(event, state)
        return null
      }
      if (event.eventName !== 'pre_tool_use') return onReadOnlyPost(event, state, kind, now, canSpeak)
      const pollLine = pollLook(event, state, kind.pollTarget, canSpeak)
      // One hint per call; the serial run still counts the call.
      const batchLine = onReadOnlyPre(event, state, kind, now, canSpeak && pollLine === null)
      return pollLine ?? batchLine
    })
    if (line === null) return output
    return output.hookType === 'context' ? { ...output, context: `${output.context}\n${line}` } : contextOutput(line)
  } catch {
    return output
  }
}

/** Advance the streaks with a failed call, given the reason hooks_tool_failure.ts already classified it with; returns the brake line when a Bash search's empty exit completes a zero-hit streak, stamping the read at `now`. On Claude Code that exit only ever arrives here, never on PostToolUse. */
export function callStreakAfterFailure(event: HookEvent, reason: string, now: number): HookOutput | null {
  try {
    const kind = callKind(event)
    const line = withStreakState(event, (state) => {
      if (!kind.readOnly) {
        breakStreaks(event, state)
        return null
      }
      Object.assign(state, { phase: 'idle', phaseAt: 0 })
      state.lastReadPostAt = now
      return reason === 'search_no_match' ? onSearchMiss(event, state, true) : null
    })
    return line === null ? null : contextOutput(line)
  } catch {
    return null
  }
}
