/** Corpus-wide session audit: streams every Claude Code transcript (JSONL) under a corpus root (default `~/.claude/projects`) and reports where the tokens actually went. Backs `token-goat session-audit`. Two strictly separated ledgers, never mixed in one column: 1. MEASURED billed tokens, read from assistant lines' `message.usage` (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`). Claude Code writes one JSONL line per streamed content block, and every line of one API response repeats the same `message.id` and the same usage object (confirmed empirically: 24,610 assistant lines, 13,263 unique ids, 0 id collisions with differing usage). Summing per line would inflate billed totals ~1.9x, so usage is counted once per unique `message.id` per file. 2. ESTIMATED content attribution (which text occupies the context), using the repo's canonical `estimateTokensFromLength` (chars/3) heuristic. These are estimates of content size, not billed units: billed input counts the whole re-sent context per call, so the two ledgers are not comparable and are labelled separately everywhere. Privacy: this module reads transcripts for structure and size only. Its output contains aggregate counts, token totals, tool names, line-type names, agent-type names, model names, bare command heads (the binary name only), and the first line of the most frequent unclassified tool errors with paths, quoted text and digits masked (tool_error_census.ts) -- never message bodies, full command lines, file paths from inside sessions, or project names. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { splitShellSegments } from './bash_extractors.js'
import { claudeConfigDir } from './claude_config_dir.js'
import { copilotCliUserRoot } from './copilot_home.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { dropDeniedRows } from './read_deny.js'
import * as readline from 'node:readline'

import { COLD_WRITE_MULTIPLIER_1H, type ColdGapAccumulator, type ColdGapCensus, type ColdGapFile, coldGapToolLabel, emptyColdGapCensus, newColdGapAccumulator } from './cold_gap.js'
import { estimateTokensFromLength } from './overflow_guard.js'
import { SURGICAL_COMMAND_RE, isShellToolName } from './harness_channels.js'
import type { ToolErrorAccumulator, ToolErrorCensus } from './tool_error_census.js'

// ---- result shapes -----------------------------------------------------------

/** Measured billed-token rollup from deduplicated `message.usage` objects. */
export interface MeasuredUsage {
  /** Unique API responses (unique `message.id` values). */
  apiCalls: number
  /** `input_tokens`: uncached input actually billed at full rate. */
  inputTokens: number
  /** `cache_creation_input_tokens`: input written to the prompt cache. */
  cacheCreationTokens: number
  /** `cache_read_input_tokens`: input served from the prompt cache. */
  cacheReadTokens: number
  outputTokens: number
}

/** Estimated content-size rollup for one attribution category. */
export interface EstimatedCategory {
  /** JSONL lines (or content blocks, for block-level categories) counted. */
  count: number
  /** Raw content bytes counted (the ground truth the estimate derives from). */
  bytes: number
  /** chars/3 estimate over those bytes. An estimate, never a billed number. */
  estTokens: number
}

/** Content attribution by source, estimated from transcript bytes. */
export interface EstimatedAttribution {
  userTurns: EstimatedCategory
  toolResults: EstimatedCategory
  assistantText: EstimatedCategory
  assistantThinking: EstimatedCategory
  toolUseInputs: EstimatedCategory
  attachments: EstimatedCategory
  harnessMeta: EstimatedCategory
  system: EstimatedCategory
  /** Bookkeeping lines never sent to the model (snapshots, mode, queue ops, unparseable). */
  otherLocal: EstimatedCategory
}

/** The estimated categories that were actually sent to the model. `otherLocal` is local bookkeeping and never enters a prompt, so it is excluded from every share and from the calibration below. */
const MODEL_VISIBLE_CATEGORIES: ReadonlyArray<keyof EstimatedAttribution> = ['toolResults', 'assistantText', 'assistantThinking', 'toolUseInputs', 'attachments', 'userTurns', 'harnessMeta', 'system']

/** The estimate measured against the billed ledger sitting beside it. Both numbers are already in this report; until they were subtracted no claim about estimator accuracy in this repository was evidence-backed. The measured side is `input_tokens + cache_creation_input_tokens`, never `input_tokens` alone: in a cached session almost every first write is billed as a cache write, so reading the uncached field as "what was sent" under-counts by an order of magnitude. */
export interface EstimatorCalibration {
  /** Bytes across {@link MODEL_VISIBLE_CATEGORIES}. */
  modelVisibleBytes: number
  /** The chars/3 estimate over those bytes. */
  estimatedTokens: number
  /** `input_tokens + cache_creation_input_tokens`: content billed the first time it entered a prompt. */
  measuredFirstWriteTokens: number
  /** `(estimated - measured) / measured`. Negative means the estimate sits below the billed figure. Zero when there is nothing measured to divide by. */
  relativeError: number
  /** Model-visible bytes per measured first-write token: the divisor the corpus says this estimator should have been using. */
  bytesPerMeasuredToken: number
}

/** Compute {@link EstimatorCalibration} from the two halves of the report that already exist. Pure, so the arithmetic is testable without a corpus. */
export function computeCalibration(estimated: EstimatedAttribution, measured: MeasuredUsage): EstimatorCalibration {
  let modelVisibleBytes = 0
  let estimatedTokens = 0
  for (const key of MODEL_VISIBLE_CATEGORIES) {
    modelVisibleBytes += estimated[key].bytes
    estimatedTokens += estimated[key].estTokens
  }
  const measuredFirstWriteTokens = measured.inputTokens + measured.cacheCreationTokens
  return {
    modelVisibleBytes,
    estimatedTokens,
    measuredFirstWriteTokens,
    relativeError: measuredFirstWriteTokens === 0 ? 0 : (estimatedTokens - measuredFirstWriteTokens) / measuredFirstWriteTokens,
    bytesPerMeasuredToken: measuredFirstWriteTokens === 0 ? 0 : modelVisibleBytes / measuredFirstWriteTokens,
  }
}

export interface ToolRollup {
  name: string
  /** tool_use invocations seen (unique tool_use ids). */
  calls: number
  /** Result content returned by the tool (estimated attribution). */
  resultBytes: number
  resultEstTokens: number
}

/** Per-attachment-kind census with a billed-cost model over the model-visible content. */
export interface AttachmentKindRollup {
  /** The harness's `attachment.type` discriminator (a fixed vocabulary, never content). */
  kind: string
  injections: number
  /** Raw JSONL line bytes, including the local-only envelope (uuid, timestamps, metadata). */
  lineBytes: number
  /** Bytes of the fields the harness actually injects into model context for this kind. */
  visibleBytes: number
  /** chars/3 estimate over visibleBytes. An estimate, never a billed number. */
  estTokens: number
  /** Sum over injections of estTokens x API calls the content stays in context (capped at the next compact boundary in the same transcript, or end of file). */
  rereadTokens: number
  /** Modeled billed cost in base-input-token equivalents: estTokens x 1.25 (cache write) + rereadTokens x 0.1 (cache read). A model, never a billed number. */
  billedEquivTokens: number
  /** Consecutive injections of this kind (within one transcript) whose visible content was byte-identical to the previous one. */
  repeatedIdentical: number
  /** Consecutive injections whose visible content changed from the previous one. */
  repeatedChanged: number
}

/** Model-visible cost of the hook_success stdout channel, split by hook origin. */
export interface HookOutputRollup {
  /** 'token-goat' when the recorded hook command invokes token-goat, 'unnamed' when the transcript kept only a label such as `command hook 1` (Claude Code 2.1.317 and later) so the origin is unknown, else 'other'. */
  origin: 'token-goat' | 'unnamed' | 'other'
  event: string
  fires: number
  /** Raw hook stdout bytes recorded locally (display-only unless copied into `content`). */
  stdoutBytes: number
  /** Bytes of the `content` field: the portion the harness injects into model context. */
  contextBytes: number
}

/** One tenth of a session's life, by API-call index within its transcript. */
export interface PositionDecile {
  decile: number
  apiCalls: number
  /** Total measured input per call in this decile (uncached + cache-write + cache-read). */
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface SessionAuditSummary {
  corpusDir: string
  filesScanned: number
  /** Files that existed but could not be opened or streamed. */
  filesFailed: number
  lines: number
  /** Lines that were not valid JSON (counted, sized under `otherLocal`). */
  parseFailedLines: number
  totalBytes: number
  runtimeMs: number
  measured: MeasuredUsage
  /** Sidechain (subagent) share of the measured ledger, already included in `measured`. */
  measuredSidechain: MeasuredUsage
  /** Content attribution by source. Estimated; see module doc. */
  estimated: EstimatedAttribution
  /** The estimate above measured against the billed ledger beside it. */
  calibration: EstimatorCalibration
  /** Ranked by result bytes, descending; complete (never truncated). */
  tools: ToolRollup[]
  /** Per-attachment-kind census, ranked by billedEquivTokens descending; complete. */
  attachmentKinds: AttachmentKindRollup[]
  /** hook_success stdout-channel census, ranked by contextBytes descending; complete. */
  hookOutputs: HookOutputRollup[]
  positionDeciles: PositionDecile[]
  /** Aggregate per-line-type census (line counts and bytes by JSONL `type`). */
  sidechainLanes: SidechainLaneRollup
  laneAgentTypes: LaneTypeRollup[]
  readInterception: ReadInterceptionRollup
  bashInterception: BashInterceptionRollup
  /** Claude Code Bash tool_use calls with a string command; commands = top-level segments. */
  shellCommands: { calls: number; commands: number; meanCommandsPerCall: number | null }
  /** Per-kind census of what actually happened after a token-goat Read deny: substituted (surgical command), shell_read (a shell reader binary on the same basename), retried (plain re-read), abandoned, compacted (a later re-read is correct by design), or unresolved (transcript ended too soon to tell). */
  denyOutcomes: DenyOutcomeKindRollup[]
  /** Corpus-wide Edit tool_result error rate, independent of any deny. Each kind's editErrorWithin10Count / editWithin10Count ratio (errors per Edit on denied paths) should be compared against this baseline. */
  editErrorBaseline: EditErrorBaseline
  lineTypes: Record<string, { lines: number; bytes: number }>
  /** Mid-trim marker census: `--- N lines omitted ---` fires inside tool results. */
  omissionMarkers: { fires: number; linesOmitted: number }
  /** The `windowDays` the scan ran with: 0 is the whole corpus, N keeps transcripts whose file was modified in the last N days. */
  windowDays: number
  /** Failed tool calls by tool and by model, classified by tool_error_class.ts. */
  toolErrors: ToolErrorCensus
  /** Cold cache re-writes by tool and command class, main sessions and subagents apart (see cold_gap.ts). */
  coldGap: ColdGapCensus
  /** Already-read deny claims, checked against same-epoch Read deliveries; other hosts are skipped. */
  alreadyReadClaims: { transcriptsChecked: number; transcriptsSkipped: number; checked: number; falseClaims: number; uncheckedNoPath: number; unmarkedMatches: number; examples: Array<{ transcript: string; line: number }> }
}

/** One deny's measured real-world outcome, tested in this fixed order so the six buckets partition every deny exactly once: a later re-read after a compaction boundary is correct by design and must never fall through to 'retried'; a shell command (sed/grep/cat/...) that reads the denied file's basename is 'shell_read' -- a real substitute the agent found on its own, not an escape from the census -- and is tested after 'substituted' so a `node <path>/token-goat.mjs` invocation (also a shell command) is never miscounted as a plain shell read; and a transcript that ends too soon to observe 3 calls is 'unresolved' rather than the misleadingly final-sounding 'abandoned'. */
export type DenyOutcome = 'compacted' | 'retried' | 'substituted' | 'shell_read' | 'unresolved' | 'abandoned'

/** One deny event's raw measurement, before per-kind aggregation. Raw tokens only -- no byte-to-token or cache-read multiplier applied; see DENY_TEMPLATES' doc comment for why. */
interface DenyRawRow {
  kind: string
  withheldBytes: number | null
  /** Count of assistant records carrying a `usage` object after this deny, to end of file. */
  R: number
  nextCallInputTotal: number
  nextCallCacheRead: number
  outcome: DenyOutcome
  /** Same test as the 'retried' outcome, but over a 10-call window instead of 3 -- exists to make the 3-call window's truncation error visible. */
  retriedWithin10: boolean
  /** A shell command in the 3-call outcome window contained the denied file's basename next to a reader binary, but not adjacent to a path separator/quote/word boundary -- too loose to credit as 'shell_read', too suggestive to silently drop. Diagnostic only; never affects `outcome`. */
  shellReadAmbiguous: boolean
  /** An Edit tool_use targeting the exact denied path occurred somewhere in the 10-call window after the deny, whether or not it errored. */
  editWithin10: boolean
  /** An Edit tool_use targeting the exact denied path, somewhere in the 10-call window after the deny, whose tool_result carried `is_error: true` -- the closest available signal that the deny caused real information loss rather than a harmless skip. */
  editErrorWithin10: boolean
}

/** Per-kind rollup of DenyRawRow for the corpus report. Rates are fractions of `count`. */
export interface DenyOutcomeKindRollup {
  kind: string
  count: number
  compactedRate: number
  retriedRate: number
  substitutedRate: number
  /** Fraction of this kind's denies whose 3-call outcome window contained a shell command reading the denied file by basename (sed/grep/cat/head/tail/awk/rg/less/nl/python/node). Subdivides what would otherwise be counted as 'abandoned'. */
  shellReadRate: number
  unresolvedRate: number
  abandonedRate: number
  retriedWithin10Rate: number
  medianWithheldBytes: number | null
  /** Fraction of this kind's denies whose message printed no byte figure at all (withheldBytes === null). Reported instead of guessing a size. */
  withheldBytesUnknownFraction: number
  medianR: number
  medianNextCallInputTotal: number
  medianNextCallCacheRead: number
  /** Count of denies (of `count`) whose window had a basename-adjacent-but-not-boundary-safe shell match: neither credited as shell_read nor silently dropped. */
  shellReadAmbiguousCount: number
  /** Count of denies (of `count`) where an Edit on the exact denied path occurred within 10 calls, whether or not it errored. The denominator for editErrorWithin10Count, so the ratio editErrorWithin10Count / editWithin10Count is errors-per-Edit on denied paths, directly comparable to editErrorBaseline.rate. */
  editWithin10Count: number
  /** Count of denies (of `count`) where an Edit on the exact denied path errored within 10 calls. Divide by editWithin10Count to get errors-per-Edit on denied paths; compare that ratio against editErrorBaseline.rate. */
  editErrorWithin10Count: number
}

/** Corpus-wide Edit error rate (all Edit tool_results, regardless of deny involvement), so a per-kind editErrorWithin10Count has a denominator to compare against. */
export interface EditErrorBaseline {
  totalEdits: number
  totalErrors: number
  rate: number
}

/** Per-corpus rollup of subagent lane files (transcripts under a `subagents/` directory). firstCallPrefixTokens is input + cache_creation + cache_read on the lane's FIRST API response: the spawn prefix (system prompt, tool and MCP manifests, inherited instruction files, and the task brief) before the subagent has done any work. prefixBilledEquivTokens models that prefix's billed carriage with the same residency model as the attachment census: written once at 1.25x, then re-read at 0.1x on each subsequent call in the lane. NOT billed units. */
export interface SidechainLaneRollup {
  /** Lane transcript files found (every *.jsonl under a subagents/ directory). */
  laneFiles: number
  /** Lane files that carried at least one assistant usage object; all statistics below cover only these. */
  lanesWithUsage: number
  meanFirstCallPrefixTokens: number
  medianFirstCallPrefixTokens: number
  p90FirstCallPrefixTokens: number
  meanCallsPerLane: number
  /** Mean bytes of the lane's first non-meta user turn: the task brief the parent wrote, as distinct from the inherited environment prefix. */
  meanBriefBytes: number
  prefixBilledEquivTokens: number
}

/** Read interception over every Read result; repeats match on normalized path. Never over-counts. */
export interface ReadInterceptionRollup {
  readResults: number
  /** Under READ_DIVERT_MAX_BYTES, is_error true, matching a divert template; UNDER-counts on drift. */
  divertedByMarker: number
  divertedBytes: number
  /** Non-diverted Read results above 10 KiB: the pool surgical reads exist to shrink. */
  fullServesOver10k: number
  fullServeBytesOver10k: number
  /** Full serves whose path had no earlier Read tool_use in the transcript: the pool the re-read divert excludes by design. */
  fullServesFirstRead: number
  /** Repeats: an earlier Read tool_use in the transcript; lane splits UNDER-count, never over-count. */
  fullServesRepeat: number
  repeatBytes: number
  /** Repeats whose own call carried an offset or limit parameter: deliberate paging, not a divert miss. */
  repeatWithRange: number
  /** Repeats served whole with no range parameter: the divert-miss candidates. */
  repeatFullNoRange: number
  /** Repeats inside transcripts that show at least one token-goat hook_success attachment, so the hook was demonstrably installed there. */
  repeatInHookedSessions: number
  /** The intersection that names a live product defect: whole-file repeats (no offset/limit) in transcripts where a token-goat hook demonstrably fired, yet the divert did not. */
  repeatFullNoRangeInHookedSessions: number
  /** Of those, repeats with a compact boundary between the prior read and this one: compaction evicted the content, so re-reading is correct by design and NOT a divert miss. */
  repeatFullNoRangeHookedAfterCompaction: number
  /** Full serves whose Read tool_use carried no usable file_path, counted as neither first nor repeat. */
  fullServesPathUnknown: number
}

/** One command-head bucket of the untouched Bash pool. The head is the binary name only (basename, .exe stripped, lowercased), never a command line. */
export interface BashHeadRollup {
  head: string
  results: number
  bytes: number
}

/** Bash-filter fire-rate census over every Bash tool_result in the corpus. markedByFilter counts results carrying a token-goat in-band marker. A matched-but-under-the-100-byte-net-savings-floor discard leaves NO trace in the transcript, so it is indistinguishable here from "no filter matched" and lands in the untouched buckets. */
export interface BashInterceptionRollup {
  bashResults: number
  markedByFilter: number
  markedBytes: number
  /** Unmarked results under BASH_SMALL_RESULT_MAX_BYTES: too small for any filter to clear the 100-byte net-savings floor by a wide margin. */
  smallUntouched: number
  smallUntouchedBytes: number
  untouched: number
  untouchedBytes: number
  untouchedEstTokens: number
  /** Residency cost of the untouched pool: est-tokens re-read on every later call in the lane until the next compact boundary, same model as the attachment census. */
  untouchedRereadTokens: number
  /** round(1.25 x untouchedEstTokens + 0.1 x untouchedRereadTokens); NOT billed units. */
  untouchedBilledEquivTokens: number
  untouchedHeads: BashHeadRollup[]
}

/** Per-agentType lane rollup, from the lane's sibling agent-<id>.meta.json (agentType field). Prefix stats cover lanes with usage only, same convention as SidechainLaneRollup. */
export interface LaneTypeRollup {
  agentType: string
  lanes: number
  lanesWithUsage: number
  meanFirstCallPrefixTokens: number
  medianFirstCallPrefixTokens: number
}

export interface SessionAuditOptions {
  /** Corpus root holding per-project transcript dirs. Default `~/.claude/projects`. */
  dir?: string
  /** Keep only transcripts whose file was modified in the last N days; 0 or absent scans everything. A transcript's mtime is its last write, so a session that began earlier but ran into the window counts in full. */
  windowDays?: number
}

// ---- internals ---------------------------------------------------------------

function emptyMeasured(): MeasuredUsage {
  return { apiCalls: 0, inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0 }
}

function emptyCategory(): EstimatedCategory {
  return { count: 0, bytes: 0, estTokens: 0 }
}

function addCategory(cat: EstimatedCategory, bytes: number): void {
  cat.count += 1
  cat.bytes += bytes
  cat.estTokens += estimateTokensFromLength(bytes)
}

/** JSONL line types that are local bookkeeping and never enter the model's context. */
const LOCAL_ONLY_TYPES = new Set([
  'file-history-snapshot',
  'queue-operation',
  'mode',
  'permission-mode',
  'last-prompt',
  'bridge-session',
  'ai-title',
])

/** Which fields of each `attachment.type` the harness injects into model context. Kinds absent here carry no model-visible payload (their bytes are local envelope only); confirmed empirically per kind against a real corpus, e.g. hook_success `stdout` is display-only and only `content` reaches the model. */
const ATTACHMENT_VISIBLE_FIELDS: Record<string, string[]> = {
  hook_success: ['content'],
  hook_additional_context: ['content'],
  task_reminder: ['content'],
  skill_listing: ['content'],
  agent_listing_delta: ['addedLines'],
  file: ['content'],
  queued_command: ['prompt'],
  plan_file_reference: ['planContent'],
  edited_text_file: ['snippet'],
  read_truncation_notice: ['banner'],
  total_tokens_reminder: ['text'],
  nested_memory: ['content'],
  mcp_instructions_delta: ['addedBlocks'],
  invoked_skills: ['skills'],
  date_change: ['newDate'],
  goal_status: ['condition'],
  task_status: ['deltaSummary', 'description'],
  command_permissions: ['allowedTools'],
}

/** Prompt-cache write premium over the base input rate (Anthropic pricing: 1.25x). */
const CACHE_WRITE_MULTIPLIER = 1.25

/** Prompt-cache read discount against the base input rate (Anthropic pricing: 0.1x). */
const CACHE_READ_MULTIPLIER = 0.1

/** hooks_read.ts templates on line one; is_error true; under READ_DIVERT_MAX_BYTES; drift under-counts. */
const READ_DIVERT_MARKER_RE = /^[^\n]*?(?:(?:was|were) already read this session|Already read |You've already read|(?:Use|Run) `token-goat (?:section|read|bash-output|config-get|skeleton|json-query|yaml-query)|token-goat bash-output --file)/
/** A divert message is a short pointer; a matching result at or above this size is a real file body that merely mentions a token-goat command, not a divert. */
const READ_DIVERT_MAX_BYTES = 2500
/** The is_error read every tool_result gate shares: only a literal true counts. */
const isErrorResult = (block: Record<string, unknown>): boolean => block['is_error'] === true
/** Non-diverted Read results at or above this size are counted as the full-serve pool surgical reads exist to shrink. */
const READ_FULL_SERVE_MIN_BYTES = 10240

/** Per-kind classifiers for every Read-deny message template hooks_read.ts's `denyOutput(` call sites can produce, derived by reading (never editing) hooks_read.ts and hints/file_type_handler.ts. Tested in array order, first match wins -- entries are ordered specific-literal-first so a message that could satisfy two templates (e.g. the .improve-state and generic session-artifact re-read denials both end in the same `sessionArtifactRecall` sentence) resolves to its own narrower kind rather than the generic one further down. This table exists because READ_DIVERT_MARKER_RE above is deliberately narrow (by its own doc comment) and was never meant to distinguish kinds -- it only flags "this looks like one of ours". A live corpus query saw divertedByMarker at 422 against a deny population believed to be roughly 1512: most denies never had a kind at all before this table existed. When adding a kind, do not take a branch's own recorded `*_deny` stat name as evidence that it is already classified. Several branches share a stat name with a sibling while emitting wording no template for that name matches, and the census then drops them silently -- it gets shorter, never empty, so there is no error to notice. Both `range_reread_deny` and `sequential_paging_deny` below were found that way, each having ridden an existing stat name (`read_served_deny`, `read_count_deny`) and matched nothing here since the branch was written. A wording is covered only when a regex in this table matches the string the branch actually prints. */
/** `tool` is the tool whose result can legitimately carry this wording, and matching is refused for any other. Without it the table matches a *document about* a deny as a deny: a Read of this repo's own fixture file, or of a measurement script quoting the text, classified as a real event. Measured over the user's session corpus, that accounted for 16 of 693 skill_ matches -- and for three of the five skill_ kinds it was every single match, so their true count was zero while the census reported activity. It also produced a non-zero `retried` rate on a Skill kind, which is structurally impossible: only a Read result carries the path that outcome matches on. The gate cannot separate a Read deny from a Read of a file quoting one -- both are Read results -- so that residual stays. Measured the same way over the same corpus, 19 of 1,595 Read-kind matches (1.2%) have the wording more than 400 bytes into the body, which is the signal that it is embedded text rather than the whole result. Result size is NOT a usable second signal here, because markdown_heading_tree_deny inlines a heading tree and is legitimately large. */
const DENY_TEMPLATES: Array<{ kind: string; re: RegExp; tool: 'Read' | 'Skill' | 'Grep' }> = [
  // hint_target.ts's sharpenRepeatedDeny replaces a verbatim repeat of any deny with this one line, so the kind the first copy had is not recoverable from the second.
  { kind: 'repeat_refusal_deny', re: /Repeat refusal of this exact call/, tool: 'Read' },
  { kind: 'skill_repeat_refusal_deny', re: /Repeat refusal of this exact call/, tool: 'Skill' },
  { kind: 'node_modules_deny', re: /node_modules is typically noise/, tool: 'Read' },
  { kind: 'lock_file_deny', re: /Lock files are rarely useful to read in full/, tool: 'Read' },
  { kind: 'tsbuildinfo_deny', re: /TypeScript incremental build cache file/, tool: 'Read' },
  { kind: 'generated_build_deny', re: /Generated\/build artifact — read the source file instead\./, tool: 'Read' },
  { kind: 'compact_sidecar_served', re: /Serving the extractive compact sidecar in place of the full file/, tool: 'Read' },
  { kind: 'notebook_sidecar_served', re: /Serving the output-stripped notebook in place of the full file/, tool: 'Read' },
  // Must stay ABOVE markdown_heading_tree_deny: this deny's message embeds the same "Large markdown file (N headings)" guidance block, so the generic alternative would swallow it and the new intervention would be uncountable. DENY_TEMPLATES is scanned with `.find`, so the more specific wording has to come first.
  { kind: 'subagent_markdown_first_read_deny', re: /Subagent first read of a large markdown file/, tool: 'Read' },
  { kind: 'markdown_heading_tree_deny', re: /Large markdown file \(\d+ headings\)/, tool: 'Read' },
  // The first alternative is a wording hooks_read.ts no longer emits (it claimed a compact-manifest section that never existed, reworded in 3d044feb). It stays because this table classifies a historical corpus, not just today's output: transcripts written before the rewording still carry the old text, and dropping the alternative silently shrank this kind from 51 events to 30 -- 41% of its history -- with a green suite. A superseded alternative is only removable once no transcript contains it, which source code cannot tell you. See the superseded-wording test in tests/deny_outcomes.test.ts.
  { kind: 'memory_md_reread_deny', re: /MEMORY\.md was read this session\. Its content is in the compact manifest|already read this session\. Memory files rarely change mid-session/, tool: 'Read' },
  { kind: 'improve_state_reread_deny', re: /Orchestrator state already read this session/, tool: 'Read' },
  { kind: 'env_reread_deny', re: /Environment files rarely change mid-session/, tool: 'Read' },
  { kind: 'session_artifact_truncated_deny', re: /File was truncated on last read\. Use `token-goat bash-output/, tool: 'Read' },
  { kind: 'session_artifact_unchanged_deny', re: /is unchanged since last read(?: \(sha(?:256)? [0-9a-f]{7}, \d+ lines?\))?\. Use `token-goat bash-output/, tool: 'Read' },
  { kind: 'session_artifact_diff_deny', re: /Content changed since last read of [\s\S]*?bash-output --file/, tool: 'Read' },
  { kind: 'session_artifact_large_deny', re: /(?:Session transcript|Tool-result file) is large \(/, tool: 'Read' },
  { kind: 'session_artifact_generic_reread_deny', re: /already read this session\. Use `token-goat bash-output --file/, tool: 'Read' },
  { kind: 'truncated_read_deny', re: /File was truncated on last read \(>33K tokens\)/, tool: 'Read' },
  { kind: 'doc_unchanged_deny', re: /is unchanged since last read(?: \(sha(?:256)? [0-9a-f]{7}, \d+ lines?\))?\. (?:Use|Run) `token-goat (?:section|read|skeleton|json-query|yaml-query)/, tool: 'Read' },
  { kind: 'doc_diff_deny', re: /Content changed since last read of [\s\S]*?(?:Use|Run) `token-goat (?:section|read|skeleton|json-query|yaml-query)/, tool: 'Read' },
  { kind: 'read_served_deny', re: /was already served in this session, byte for byte/, tool: 'Read' },
  // Its own kind rather than folded into read_served_deny above, whose stat name this branch shares: the wording is disjoint (a span, not a byte-for-byte whole serve) and so is the follow-up it invites, since the model still needs part of that span and has to choose a narrower call rather than recall the whole result. `were` since the range deny's grammar was fixed; `was` in transcripts written before it.
  { kind: 'range_reread_deny', re: /Lines \d+\.\.\d+ of [\s\S]*?(?:was|were) already read this session/, tool: 'Read' },
  { kind: 'markdown_already_read_deny', re: /Markdown file already read this session\./, tool: 'Read' },
  { kind: 'read_count_deny', re: /(?:Read|Tried to read) this file \d+ times already/, tool: 'Read' },
  // Shares read_count_deny's stat name and matches none of its wording: this branch fires on the SHAPE of the reads (consecutive line windows walking one file) rather than on their count, and says so.
  { kind: 'range_evasion_lock_deny', re: /Line-range reads of this file are locked/, tool: 'Read' },
  { kind: 'sequential_paging_deny', re: /Sequential line-range paging detected on /, tool: 'Read' },
  { kind: 'generic_reread_deny', re: /was already read this session \(\d+ read/, tool: 'Read' },
  { kind: 'large_file_deny', re: /is very large \(\d+(?:\.\d+)?KB\)\./, tool: 'Read' },
  { kind: 'file_type_handler_deny', re: /too large to preview \(exceeds the in-hook scan cap\)|cannot be read as text\.|Read cannot return spreadsheet content|Read cannot return slide content|Read cannot return document content|Use Read with offset and limit parameters to read specific line ranges/, tool: 'Read' },
  // Skill-tool denies from src/hooks_skill.ts's preSkillHandler -- kind names prefixed skill_ so they read as a family, distinct from the Read-deny kinds above. The two heading-tree wordings share the prose around them ("...its heading tree...instead of the full body. Use `token-goat skill-section NAME '<heading>'`...") but each anchors on an infix the other never emits -- truncated always says "shows N of M headings below" (no "inlined"), complete always says "(N headings) is inlined below" (no "shows") -- so neither regex can match the other's text; skill_heading_tree_truncated_deny is still listed first on the same specific-before-generic principle as markdown_heading_tree_deny above, in case a future rewording narrows the gap.
  { kind: 'skill_already_loaded_deny', re: /was already loaded this session and is cached/, tool: 'Skill' },
  { kind: 'skill_compact_slice_deny', re: /has a compact slice available/, tool: 'Skill' },
  // The compact slice has two outcomes and they are separate kinds because they cost different things: the pointer above withholds the slice behind a command, this one inlines the slice and withholds only the rest of the body. Its "(N bytes) is inlined below" cannot collide with the heading-tree wording below, which requires "heading tree (N headings) is inlined below".
  { kind: 'skill_compact_slice_inlined_deny', re: /compact slice \(\d+ bytes\) is inlined below instead of the full body/, tool: 'Skill' },
  { kind: 'skill_heading_tree_truncated_deny', re: /heading tree shows \d+ of \d+ headings below instead of the full body/, tool: 'Skill' },
  { kind: 'skill_heading_tree_complete_deny', re: /heading tree \(\d+ headings\) is inlined below instead of the full body/, tool: 'Skill' },
  // hooks_grep.ts's inlineSymbolGrepHandler: the Grep deny that carries one symbol's body (hints.inline_symbol_body). The Grep's path, when it is a file, keys the follow-up checks.
  { kind: 'inline_symbol_body_deny', re: /symbol body \(\d+ bytes\) is inlined below/, tool: 'Grep' },
]

/** Every kind DENY_TEMPLATES can classify, exported so the suite can assert its fixture set covers all of them. Without that assertion a kind added to the array without a fixture is never exercised by any test: it can be born stale, match nothing the code emits, and drop its events from the census silently, which is the exact failure the fixtures exist to prevent. */
export const DENY_TEMPLATE_KINDS: readonly string[] = DENY_TEMPLATES.map((t) => t.kind)

/** Deny kinds whose wording says a file was already read or served this session: the claims to check. */
export const ALREADY_READ_CLAIM_KINDS: ReadonlySet<string> = new Set(['read_served_deny', 'range_reread_deny', 'markdown_already_read_deny', 'generic_reread_deny', 'memory_md_reread_deny', 'improve_state_reread_deny', 'env_reread_deny', 'session_artifact_generic_reread_deny', 'doc_unchanged_deny', 'session_artifact_unchanged_deny'])
// Excluded: truncated_* x2 (partial), *_diff_* x2 (changed), read_count (a count, not a held copy).
/** How many false already-read claims the report names, each with its transcript line. */
const ALREADY_READ_EXAMPLE_MAX = 5

/** Kinds whose message template prints a byte figure (formatBytes/toKB style) that parseWithheldBytes can extract. Every other kind's withheldBytes is unconditionally null -- not every template prints a size, and guessing one from unrelated digits in the message (e.g. a reread count, or bytes inside a fenced diff) would be worse than admitting it is unknown. */
const DENY_KINDS_WITH_SIZE = new Set(['large_file_deny', 'session_artifact_large_deny', 'file_type_handler_deny'])

/** Matches a `formatBytes`/`toKB`-style size figure ("123KB", "12.3 MB", "40 B") inside a deny message. */
const DENY_SIZE_RE = /(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)\b/

/** Extracts the withheld-bytes figure a deny message prints, or null when this kind's template never prints one (see DENY_KINDS_WITH_SIZE). */
function parseWithheldBytes(kind: string, text: string): number | null {
  if (!DENY_KINDS_WITH_SIZE.has(kind)) return null
  const m = DENY_SIZE_RE.exec(text)
  if (m === null) return null
  const n = Number.parseFloat(m[1]!)
  const unit = m[2]!.toUpperCase()
  const mult = unit === 'B' ? 1 : unit === 'KB' ? 1024 : unit === 'MB' ? 1024 * 1024 : unit === 'GB' ? 1024 ** 3 : 1024 ** 4
  return Math.round(n * mult)
}

// A shell command invoking one of token-goat's own surgical-read commands is SURGICAL_COMMAND_RE (harness_channels.ts), shared with the hint follow-through check; it matches after a shell separator too, so `cd x && token-goat section ...` and `node dist/token-goat.mjs read ...` are recognized.

/** Reader binaries counted as a manual "shell read" substitute for a denied token-goat Read: the agent routed around the deny with a plain shell command instead of a surgical one. `node`/`python` are included because they read files directly (`node -e`, a one-off script) as often as they invoke tooling -- a `node .../token-goat.mjs` invocation is caught by SURGICAL_COMMAND_RE first, so it never reaches this check (see the outcome classification order). */
const SHELL_READER_TOKEN_RE = /\b(?:sed|grep|cat|head|tail|awk|rg|less|nl|python3?|node)\b/

/** Escapes a string for literal use inside a RegExp source. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether a Bash command reads the denied file by basename via a shell reader binary. 'none': no reader binary present, or the basename never appears in the command at all. 'ambiguous': a reader binary is present and the basename appears as a raw substring, but not adjacent to a path separator, quote, or word boundary -- e.g. `index.ts` inside `myindex.tsx`. A bare substring test on a short basename would over-credit this; report it separately instead of silently guessing either way. 'match': the basename appears adjacent to a boundary that makes it a real argument. */
function shellReadMatch(command: string, basename: string): 'none' | 'ambiguous' | 'match' {
  if (basename === '' || !SHELL_READER_TOKEN_RE.test(command)) return 'none'
  if (!command.includes(basename)) return 'none'
  const escaped = escapeRegExp(basename)
  const strict = new RegExp(`(?:^|["'\`/\\\\\\s])${escaped}(?:$|["'\`/\\\\\\s,;:)])`)
  return strict.test(command) ? 'match' : 'ambiguous'
}

/** In-band markers token-goat's bash filters and recall/delta hints leave inside a Bash tool_result. A filter that matched but fell under the 100-byte net-savings floor prints the original unchanged with no marker, so this UNDER-counts fires and cannot see that case. */
const BASH_FILTER_MARKER_RE = /\[token-goat[:\]]/
/** Unmarked Bash results under this size are bucketed as too small to be a meaningful compression target (the filter floor alone is 100 bytes of net savings). */
export const BASH_SMALL_RESULT_MAX_BYTES = 1024

/** First binary name of a Bash command: strips leading parens, env assignments and a cd prefix, then basenames the first token, drops a trailing .exe and lowercases. Aggregation key only; the full command line is never stored or emitted. */
export function commandHead(raw: string): string {
  let s = raw.trim()
  for (let guard = 0; guard < 20; guard++) {
    const stripped = s.replace(/^[(\s]+/, '')
    const env = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(stripped)
    if (env !== null) {
      s = stripped.slice(env[0].length)
      continue
    }
    const cd = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)[^\S\n]*(?:&&|;|\n)\s*/.exec(stripped)
    if (cd !== null) {
      s = stripped.slice(cd[0].length)
      continue
    }
    if (stripped === s) break
    s = stripped
  }
  const m = /^"([^"]+)"|^'([^']+)'|^(\S+)/.exec(s)
  const tok = m === null ? '' : (m[1] ?? m[2] ?? m[3] ?? '')
  const base = tok.split(/[\\/]/).pop() ?? ''
  const head = base.replace(/\.exe$/i, '').toLowerCase()
  return head === '' ? '(none)' : head
}

// A relative file_path resolves against the record's cwd; absoluteness is read from the path's form, never the host.
function resolveReadPath(filePath: string, cwd: unknown): string {
  const absoluteForm = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(filePath)
  return typeof cwd === 'string' && !absoluteForm ? path.join(cwd, filePath) : filePath
}

/** Normalizes a Read file_path for repeat detection only: forward slashes, lowercase (Windows paths are case-insensitive and the corpus mixes spellings). Never emitted. */
function normalizeReadPath(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

/** Total UTF-8 bytes of every string nested anywhere inside a JSON value. */
function deepStringBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (Array.isArray(value)) return value.reduce((acc: number, v) => acc + deepStringBytes(v), 0)
  if (value !== null && typeof value === 'object') {
    return Object.values(value).reduce((acc: number, v) => acc + deepStringBytes(v), 0)
  }
  return 0
}

/** The generic mid-trim marker every tool filter's line cap emits (tool_filters/helpers.ts), plus the git.ts spellings. */
// `more` is optional because not every filter writes it: the cloud filter's spelling is `[token-goat: N plan detail lines omitted]`, which fell straight through this and left its discarded lines out of the census entirely. tests/guards/omission_markers_are_all_countable.test.ts renders every marker template in src/tool_filters against this pattern, so the next spelling fails the suite rather than going uncounted.
export const OMISSION_MARKER_RE = /(?:--- (\d+) lines omitted ---|\[token-goat: \+?(\d+) (?:more )?[a-z ]*lines? omitted\]|--- patch: (\d+) lines omitted by token-goat ---|\.\.\. (\d+) lines omitted by token-goat \.\.\.)/g

/** Flatten a tool_result `content` field (string or array of text blocks) to its text length and text. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    let text = ''
    for (const block of content) {
      if (block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
        text += (block as { text: string }).text
      }
    }
    return text
  }
  return ''
}

/** The fields auditOneFile reads off a transcript line's `message`; each is unchecked until used, because a hand-edited or truncated transcript can hold anything there. */
interface TranscriptMessage {
  id?: unknown
  model?: unknown
  usage?: Record<string, unknown>
  content?: unknown
}

interface PerCallUsage {
  inputTotal: number
  cacheRead: number
  output: number
}

/** Whether a `*.jsonl` entry is safe to open: a file, a directory (kept as before), or a link to a file. */
function isListableTranscript(full: string, entry: fs.Dirent): boolean {
  if (entry.isFile() || entry.isDirectory()) return true
  // A FIFO, socket or device would block the audit's open, so it is left out.
  if (!entry.isSymbolicLink()) return false
  try {
    return fs.statSync(full).isFile()
  } catch {
    // A broken link has nothing to read.
    return false
  }
}

/** List every `*.jsonl` transcript under `corpusDir` (one level of project dirs, plus loose files, or a single file). */
export function listCorpusTranscripts(corpusDir: string): string[] {
  if (!fs.existsSync(corpusDir)) return []
  try {
    const stat = fs.statSync(corpusDir)
    if (stat.isFile()) {
      return corpusDir.endsWith('.jsonl') ? [corpusDir] : []
    }
  } catch {
    return []
  }
  const found: string[] = []
  // Recurse the whole tree: modern Claude Code stores subagent and workflow transcripts under <project>/<session>/subagents/**, and a two-level walk misses them (measured on one real corpus: 6,022 of 11,555 transcripts, carrying 65% of all API calls and 57% of cache-read billing).
  const walk = (dir: string, entries: fs.Dirent[]): void => {
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.name.endsWith('.jsonl')) {
        if (isListableTranscript(full, entry)) found.push(full)
      } else if (entry.isDirectory()) {
        let inner: fs.Dirent[]
        try {
          inner = fs.readdirSync(full, { withFileTypes: true })
        } catch {
          continue
        }
        walk(full, inner)
      }
    }
  }
  try {
    walk(corpusDir, fs.readdirSync(corpusDir, { withFileTypes: true }))
  } catch {
    // best-effort
  }
  return found.sort()
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** The transcripts whose file was last written at or after `sinceMs`; one that cannot be stat'ed is dropped, as the walker drops an unreadable directory. */
function modifiedSince(files: readonly string[], sinceMs: number): string[] {
  return files.filter((file) => {
    try {
      return fs.statSync(file).mtimeMs >= sinceMs
    } catch {
      return false
    }
  })
}

export function defaultCorpusDir(): string {
  const claudeDir = path.join(claudeConfigDir(), 'projects')
  if (fs.existsSync(claudeDir) && listCorpusTranscripts(claudeDir).length > 0) {
    return claudeDir
  }
  const home = os.homedir()
  const appData = process.env['APPDATA'] || path.join(home, 'AppData', 'Roaming')
  const candidates = [
    claudeDir,
    path.join(appData, 'Code', 'User', 'workspaceStorage'),
    path.join(appData, 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'),
    path.join(home, 'Library', 'Application Support', 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Code', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Code - Insiders', 'User', 'workspaceStorage'),
    path.join(copilotCliUserRoot(home), 'session-state'),
  ]
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && listCorpusTranscripts(cand).length > 0) {
        return cand
      }
    } catch {
      // continue
    }
  }
  return claudeDir
}

/** Stream one transcript into the accumulating summary. Throws only on stream-open failure. */
/** One subagent lane transcript's observation, consumed by the corpus-level SidechainLaneRollup. firstPrefixTokens stays null when the lane carried no assistant usage at all. */
interface LaneObservation {
  firstPrefixTokens: number | null
  calls: number
  briefBytes: number
  agentType: string
}

async function auditOneFile(filePath: string, s: SessionAuditSummary, toolMap: Map<string, ToolRollup>, attachmentMap: Map<string, AttachmentKindRollup>, hookMap: Map<string, HookOutputRollup>, laneObservations: LaneObservation[], bashHeadMap: Map<string, BashHeadRollup>, denyRows: DenyRawRow[], toolErrorAcc: ToolErrorAccumulator, coldGapAcc: ColdGapAccumulator, projectSeenIds: Set<string>): Promise<void> {
  const isLane = filePath.split(/[\\/]/).includes('subagents')
  let laneFirstPrefix: number | null = null
  let laneBriefBytes = -1
  const toolNameById = new Map<string, string>()
  const coldFile: ColdGapFile = coldGapAcc.beginFile(path.basename(filePath, path.extname(filePath)), isLane ? 'subagent' : 'main')
  // Tool-error census: tool_use id -> the issuing line's model, and for Bash the full command, which classifyToolError needs to tell an empty grep from any other exit 1.
  const modelById = new Map<string, string>()
  const bashCommandById = new Map<string, string>()
  // Bash census bookkeeping: tool_use id -> command head, plus the residency pending list for untouched results (same compact-boundary model as attachments).
  const bashHeadById = new Map<string, string>()
  let pendingBashReread: Array<{ tokens: number; atCall: number; lane: number }> = []
  // Read first/repeat bookkeeping: tool_use id -> whether an earlier Read tool_use in THIS transcript already targeted the path, and whether this call carried offset/limit. Folded into the summary at end of file so repeatInHookedSessions can see hook fires that appear later in the stream.
  const readCallById = new Map<string, { wasSeenBefore: boolean; hasRange: boolean; afterCompaction: boolean }>()
  // tool_use id -> normalized file_path, so a deny-outcome row opened at tool_result time (which only carries the tool_use_id) can recover the path it denied.
  const readPathById = new Map<string, string>()
  // Edit tool_use id -> normalized file_path, so the Edit-error canary can tell whether an Edit targeted the exact denied path.
  const editPathById = new Map<string, string>()
  // Edit tool_use id -> true once its tool_result carries is_error: true. Populated at tool_result time; read back once at end-of-file finalization, by which point every Edit in this file has resolved.
  const editErrorById = new Map<string, boolean>()
  // Normalized path -> compact-boundary count at its last Read tool_use, so a repeat can tell whether a compaction intervened (the boundary count is file-wide, not per lane; reads are overwhelmingly main-chain).
  const readPathEpoch = new Map<string, number>()
  let compactEpoch = 0
  // Lane and path (deliveryKey) -> epoch of the last delivered Read result; a deny delivers nothing.
  const deliveredReadEpoch = new Map<string, number>()
  // A sidechain Read never supports a main-lane claim, nor the reverse.
  const deliveryKey = (line: Record<string, unknown>, filePath: string): string => `${line['isSidechain'] === true ? 1 : 0}:${filePath}`
  // 1-based line number in this transcript, counting blank lines, so an example names the real line.
  let fileLines = 0
  // Set by a user or assistant record with a message object; a transcript without one is another host's.
  let sawClaudeCodeShape = false
  const transcriptName = path.basename(filePath)
  // Deny-outcome census: one entry per Read deny still watching its post-deny call window. Finalized (outcome/retriedWithin10 computed, R/nextCall filled from perCall) once the stream ends, so R and "the next API call" can see the whole file rather than only what came before this point in it.
  interface OpenDenyState {
    kind: string
    withheldBytes: number | null
    path: string
    basename: string
    callIndexAtDeny: number
    compactEpochAtOpen: number
    /** compactEpoch snapshotted at the 3rd tool call after this deny, or at end-of-file if fewer than 3 tool calls ever arrived. Compared against compactEpochAtOpen to decide the 'compacted' outcome. */
    compactEpochAtWindow: number | null
    toolCalls: Array<{
      isReadSamePath: boolean
      isSurgicalSamePath: boolean
      isShellReadSamePath: boolean
      /** A shell reader binary and the basename were both present, but not boundary-adjacent -- see shellReadMatch's 'ambiguous' case. */
      isShellReadAmbiguous: boolean
      /** The tool_use id of this call, IF it was an Edit on the exact denied path -- looked up in editErrorById at finalization, once every Edit in the file has resolved. undefined for every other call. */
      editCallId: string | undefined
    }>
  }
  const openDenies: OpenDenyState[] = []
  let sawTokenGoatHook = false
  let fileRepeats = 0
  let fileRepeatsFullNoRange = 0
  let fileRepeatsFullNoRangeAfterCompaction = 0
  const usageSeenIds = new Set<string>()
  let fileCalls = 0
  const perCall: PerCallUsage[] = []
  // Residency model for attachment reread cost: each injection stays in context from its API-call index until the next compact boundary on its lane (main vs sidechain), or end of transcript. laneCalls[0] counts main-chain API calls, laneCalls[1] sidechain calls.
  const laneCalls = [0, 0]
  let pendingReread: Array<{ kind: string; tokens: number; atCall: number; lane: number }> = []
  const lastVisibleByKind = new Map<string, string>()
  const flushLane = (lane: number): void => {
    const kept: typeof pendingReread = []
    for (const p of pendingReread) {
      if (p.lane !== lane) {
        kept.push(p)
        continue
      }
      attachmentRollup(attachmentMap, p.kind).rereadTokens += p.tokens * Math.max(0, laneCalls[lane]! - p.atCall)
    }
    pendingReread = kept
    const keptBash: typeof pendingBashReread = []
    for (const p of pendingBashReread) {
      if (p.lane !== lane) {
        keptBash.push(p)
        continue
      }
      s.bashInterception.untouchedRereadTokens += p.tokens * Math.max(0, laneCalls[lane]! - p.atCall)
    }
    pendingBashReread = keptBash
  }
  const stream = fs.createReadStream(filePath)
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  const streamFailure = new Promise<never>((_, reject) => stream.on('error', reject))
  const consume = (async () => {
    for await (const line of rl) {
      fileLines += 1
      if (line.length === 0) continue
      s.lines += 1
      const lineBytes = Buffer.byteLength(line, 'utf8')
      s.totalBytes += lineBytes
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = undefined
      }
      // A line that is valid JSON but not an object (`null`, a number, an array) is as unusable as one that does not parse.
      if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        s.parseFailedLines += 1
        addCategory(s.estimated.otherLocal, lineBytes)
        continue
      }
      const obj = parsed as Record<string, unknown>
      const type = typeof obj['type'] === 'string' ? obj['type'] : (typeof obj['kind'] === 'number' ? `vscode:kind${obj['kind']}` : '(untyped)')
      if ((type === 'user' || type === 'assistant') && obj['message'] !== null && typeof obj['message'] === 'object') sawClaudeCodeShape = true
      const census = (s.lineTypes[type] ??= { lines: 0, bytes: 0 })
      census.lines += 1
      census.bytes += lineBytes
      if (LOCAL_ONLY_TYPES.has(type)) {
        addCategory(s.estimated.otherLocal, lineBytes)
        continue
      }
      const message = (obj['message'] !== null && typeof obj['message'] === 'object' && !Array.isArray(obj['message']) ? obj['message'] : undefined) as TranscriptMessage | undefined
      if (type === 'assistant' && message !== undefined) {
        const usage = message.usage !== null && typeof message.usage === 'object' ? message.usage : undefined
        const coldLane = obj['isSidechain'] === true ? 1 : 0
        const coldMs = typeof obj['timestamp'] === 'string' && Number.isFinite(Date.parse(obj['timestamp'])) ? Date.parse(obj['timestamp']) : null
        if (typeof message.id === 'string' && usageSeenIds.has(message.id)) coldFile.line(coldLane, message.id, coldMs)
        if (usage !== undefined && typeof message.id === 'string' && !usageSeenIds.has(message.id) && !projectSeenIds.has(message.id)) {
          usageSeenIds.add(message.id)
          projectSeenIds.add(message.id)
          fileCalls += 1
          const num = (k: string): number => (typeof usage[k] === 'number' ? (usage[k] as number) : 0)
          const input = num('input_tokens')
          const cacheWrite = num('cache_creation_input_tokens')
          const cacheRead = num('cache_read_input_tokens')
          const output = num('output_tokens')
          s.measured.apiCalls += 1
          s.measured.inputTokens += input
          s.measured.cacheCreationTokens += cacheWrite
          s.measured.cacheReadTokens += cacheRead
          s.measured.outputTokens += output
          if (obj['isSidechain'] === true) {
            s.measuredSidechain.apiCalls += 1
            s.measuredSidechain.inputTokens += input
            s.measuredSidechain.cacheCreationTokens += cacheWrite
            s.measuredSidechain.cacheReadTokens += cacheRead
            s.measuredSidechain.outputTokens += output
          }
          if (isLane && laneFirstPrefix === null) laneFirstPrefix = input + cacheWrite + cacheRead
          perCall.push({ inputTotal: input + cacheWrite + cacheRead, cacheRead, output })
          const cacheSplit = usage['cache_creation'] !== null && typeof usage['cache_creation'] === 'object' ? (usage['cache_creation'] as Record<string, unknown>) : {}
          const tier = (k: string): number => (typeof cacheSplit[k] === 'number' ? (cacheSplit[k] as number) : 0)
          coldFile.request(coldLane, message.id, coldMs, { input, cacheWrite, cacheRead, cacheWrite5m: tier('ephemeral_5m_input_tokens'), cacheWrite1h: tier('ephemeral_1h_input_tokens') })
          const callLane = obj['isSidechain'] === true ? 1 : 0
          laneCalls[callLane] = laneCalls[callLane]! + 1
        }
        const blocks = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : []
        for (const block of blocks) {
          if (block === null || typeof block !== 'object') continue
          if (block['type'] === 'text' && typeof block['text'] === 'string') {
            addCategory(s.estimated.assistantText, Buffer.byteLength(block['text'], 'utf8'))
          } else if (block['type'] === 'thinking' && typeof block['thinking'] === 'string') {
            addCategory(s.estimated.assistantThinking, Buffer.byteLength(block['thinking'], 'utf8'))
          } else if (block['type'] === 'redacted_thinking' && typeof block['data'] === 'string') {
            addCategory(s.estimated.assistantThinking, Buffer.byteLength(block['data'], 'utf8'))
          } else if (block['type'] === 'tool_use' && typeof block['id'] === 'string') {
            const name = typeof block['name'] === 'string' ? block['name'] : '(unnamed)'
            if (!toolNameById.has(block['id'])) {
              toolNameById.set(block['id'], name)
              toolRollup(toolMap, name).calls += 1
              const model = typeof message.model === 'string' && message.model !== '' ? message.model : undefined
              if (model !== undefined) modelById.set(block['id'], model)
              toolErrorAcc.countCall(name, model)
              const input = (block['input'] !== null && typeof block['input'] === 'object' ? block['input'] : {}) as Record<string, unknown>
              if (typeof message.id === 'string') coldFile.toolUse(coldLane, message.id, coldGapToolLabel(name, name === 'Bash' && typeof input['command'] === 'string' ? input['command'] : undefined, commandHead))
              let readNorm: string | undefined
              let editNorm: string | undefined
              if (isShellToolName(name) && typeof input['command'] === 'string') {
                bashHeadById.set(block['id'], commandHead(input['command']))
                s.shellCommands.calls += 1
                s.shellCommands.commands += splitShellSegments(input['command']).length
                bashCommandById.set(block['id'], input['command'])
              } else if (name === 'Read' && typeof input['file_path'] === 'string') {
                readNorm = normalizeReadPath(resolveReadPath(input['file_path'], obj['cwd']))
                const priorEpoch = readPathEpoch.get(readNorm)
                readCallById.set(block['id'], { wasSeenBefore: priorEpoch !== undefined, hasRange: input['offset'] !== undefined || input['limit'] !== undefined, afterCompaction: priorEpoch !== undefined && compactEpoch > priorEpoch })
                readPathById.set(block['id'], readNorm)
                readPathEpoch.set(readNorm, compactEpoch)
              } else if (name === 'Grep' && typeof input['path'] === 'string') {
                readPathById.set(block['id'], normalizeReadPath(input['path']))
              } else if (name === 'Edit' && typeof input['file_path'] === 'string') {
                editNorm = normalizeReadPath(input['file_path'])
                editPathById.set(block['id'], editNorm)
                s.editErrorBaseline.totalEdits += 1
              }
              // Deny-outcome census: this tool_use is "one tool call" (TASK 2's definition) for every open deny still watching its 3-/10-call window. A Bash command matching SURGICAL_COMMAND_RE against the denied path's basename is 'substituted'; a Bash command reading the denied path via a shell reader binary (sed/grep/cat/...) is 'shell_read'; a Read of the exact same normalized path is 'retried'; an Edit of the exact same normalized path records its tool_use id so the finalization pass can look up whether it errored, once every Edit in this file has resolved. All checks run regardless of which open deny they belong to -- a call can resolve several open denies from earlier in the file.
              if (openDenies.length > 0) {
                // Folded, because the only thing this is compared against is o.basename, which comes from readPathById and so has already been through normalizeReadPath's toLowerCase. Matching a lower-cased basename against a raw command line booked every capitalised filename as abandoned -- CLAUDE.md, README.md, MEMORY.md -- which is most of the corpus for the markdown deny kinds. SURGICAL_COMMAND_RE and SHELL_READER_TOKEN_RE hold only lower-case literals, so folding cannot weaken either. Used for matching only; nothing downstream displays it.
                const bashCommand = isShellToolName(name) && typeof input['command'] === 'string' ? input['command'].toLowerCase() : undefined
                for (const o of openDenies) {
                  if (o.toolCalls.length >= 10) continue
                  const isReadSamePath = readNorm !== undefined && o.path !== '' && readNorm === o.path
                  const isSurgicalSamePath = bashCommand !== undefined && o.basename !== '' && SURGICAL_COMMAND_RE.test(bashCommand) && bashCommand.includes(o.basename)
                  const shellRead = bashCommand !== undefined && o.basename !== '' ? shellReadMatch(bashCommand, o.basename) : 'none'
                  const isEditSamePath = editNorm !== undefined && o.path !== '' && editNorm === o.path
                  o.toolCalls.push({
                    isReadSamePath,
                    isSurgicalSamePath,
                    isShellReadSamePath: shellRead === 'match',
                    isShellReadAmbiguous: shellRead === 'ambiguous',
                    editCallId: isEditSamePath ? block['id'] : undefined,
                  })
                  if (o.toolCalls.length === 3) o.compactEpochAtWindow = compactEpoch
                }
              }
            }
            let inputBytes: number
            try {
              inputBytes = Buffer.byteLength(JSON.stringify(block['input'] ?? null), 'utf8')
            } catch {
              inputBytes = 0
            }
            addCategory(s.estimated.toolUseInputs, inputBytes)
          }
        }
        continue
      }
      if (type === 'user' && message !== undefined) {
        const blocks = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : []
        let sawToolResult = false
        for (const block of blocks) {
          if (block === null || typeof block !== 'object' || block['type'] !== 'tool_result') continue
          sawToolResult = true
          const text = toolResultText(block['content'])
          const bytes = Buffer.byteLength(text, 'utf8')
          const id = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : ''
          const name = toolNameById.get(id) ?? '(unknown)'
          addCategory(s.estimated.toolResults, bytes)
          const roll = toolRollup(toolMap, name)
          if (!toolNameById.has(id)) {
            roll.calls += 1
            toolErrorAcc.countCall(name, undefined)
          }
          roll.resultBytes += bytes
          roll.resultEstTokens += estimateTokensFromLength(bytes)
          if (isErrorResult(block)) {
            const denialKind = obj['toolDenialKind']
            const command = bashCommandById.get(id)
            toolErrorAcc.countError(name, modelById.get(id), text, { ...(typeof denialKind === 'string' ? { denialKind } : {}), ...(command !== undefined ? { command } : {}) })
          }
          if (name === 'Edit' && isErrorResult(block)) {
            s.editErrorBaseline.totalErrors += 1
            editErrorById.set(id, true)
          }
          // Deny-outcome census: orthogonal to the Read-only divert/full-serve split below -- a deny template match opens a new pending row that watches the calls following it in this same file. Each template names the tool whose result can carry its wording and matches only that tool, so a Read of a file which merely quotes a deny is not counted as one. Skill denies from hooks_skill.ts have no path, so readPathById.get(id) misses and path/basename fall back to '', which safely never matches the path-keyed isReadSamePath/isEditSamePath/isSurgicalSamePath checks further down -- and with the tool gate in place those three outcomes are now unreachable for a Skill row rather than reachable only by contamination.
          if (name === 'Read' || name === 'Skill' || name === 'Grep') {
            const denyTemplate = DENY_TEMPLATES.find((t) => t.tool === name && t.re.test(text))
            // Counted only when is_error is true: a non-error body that quotes a template is a delivery.
            if (denyTemplate !== undefined && isErrorResult(block)) {
              const path = readPathById.get(id) ?? ''
              const lastSlash = path.lastIndexOf('/')
              openDenies.push({
                kind: denyTemplate.kind,
                withheldBytes: parseWithheldBytes(denyTemplate.kind, text),
                path,
                basename: lastSlash === -1 ? path : path.slice(lastSlash + 1),
                callIndexAtDeny: perCall.length,
                compactEpochAtOpen: compactEpoch,
                compactEpochAtWindow: null,
                toolCalls: [],
              })
              // Claim only on the is_error deny marker; a non-error body that quotes a template is a delivery.
              if (ALREADY_READ_CLAIM_KINDS.has(denyTemplate.kind)) {
                if (path === '') {
                  s.alreadyReadClaims.uncheckedNoPath += 1
                } else {
                  s.alreadyReadClaims.checked += 1
                  if (deliveredReadEpoch.get(deliveryKey(obj, path)) !== compactEpoch) {
                    s.alreadyReadClaims.falseClaims += 1
                    if (s.alreadyReadClaims.examples.length < ALREADY_READ_EXAMPLE_MAX) s.alreadyReadClaims.examples.push({ transcript: transcriptName, line: fileLines })
                  }
                }
              }
            } else if (denyTemplate !== undefined && ALREADY_READ_CLAIM_KINDS.has(denyTemplate.kind)) {
              // Unmarked match: counted only as unmarkedMatches, else quoted refusal text inflates deny stats.
              s.alreadyReadClaims.unmarkedMatches += 1
            }
          }
          if (name === 'Read') {
            s.readInterception.readResults += 1
            // A non-error body is a delivery even if it quotes a deny template; is_error marks a deny.
            const deliveredPath = readPathById.get(id)
            if (!isErrorResult(block) && deliveredPath !== undefined) deliveredReadEpoch.set(deliveryKey(obj, deliveredPath), compactEpoch)
            // Divert needs is_error true; without it, a quoted deny template is a served file, not a divert.
            if (bytes < READ_DIVERT_MAX_BYTES && isErrorResult(block) && READ_DIVERT_MARKER_RE.test(text)) {
              s.readInterception.divertedByMarker += 1
              s.readInterception.divertedBytes += bytes
            } else if (bytes >= READ_FULL_SERVE_MIN_BYTES) {
              s.readInterception.fullServesOver10k += 1
              s.readInterception.fullServeBytesOver10k += bytes
              const call = readCallById.get(id)
              if (call === undefined) {
                s.readInterception.fullServesPathUnknown += 1
              } else if (call.wasSeenBefore) {
                s.readInterception.fullServesRepeat += 1
                s.readInterception.repeatBytes += bytes
                fileRepeats += 1
                if (call.hasRange) {
                  s.readInterception.repeatWithRange += 1
                } else {
                  s.readInterception.repeatFullNoRange += 1
                  fileRepeatsFullNoRange += 1
                  if (call.afterCompaction) fileRepeatsFullNoRangeAfterCompaction += 1
                }
              } else {
                s.readInterception.fullServesFirstRead += 1
              }
            }
          } else if (isShellToolName(name)) {
            const b = s.bashInterception
            b.bashResults += 1
            if (BASH_FILTER_MARKER_RE.test(text)) {
              b.markedByFilter += 1
              b.markedBytes += bytes
            } else if (bytes < BASH_SMALL_RESULT_MAX_BYTES) {
              b.smallUntouched += 1
              b.smallUntouchedBytes += bytes
            } else {
              b.untouched += 1
              b.untouchedBytes += bytes
              const tokens = estimateTokensFromLength(bytes)
              b.untouchedEstTokens += tokens
              const lane = obj['isSidechain'] === true ? 1 : 0
              pendingBashReread.push({ tokens, atCall: laneCalls[lane]!, lane })
              const head = bashHeadById.get(id) ?? '(unknown)'
              let headRoll = bashHeadMap.get(head)
              if (headRoll === undefined) {
                headRoll = { head, results: 0, bytes: 0 }
                bashHeadMap.set(head, headRoll)
              }
              headRoll.results += 1
              headRoll.bytes += bytes
            }
          }
          OMISSION_MARKER_RE.lastIndex = 0
          for (const m of text.matchAll(OMISSION_MARKER_RE)) {
            s.omissionMarkers.fires += 1
            s.omissionMarkers.linesOmitted += Number(m[1] ?? m[2] ?? m[3] ?? m[4] ?? 0)
          }
        }
        if (!sawToolResult) {
          const target = obj['isMeta'] === true ? s.estimated.harnessMeta : s.estimated.userTurns
          let contentBytes = 0
          if (typeof message.content === 'string') {
            contentBytes = Buffer.byteLength(message.content, 'utf8')
          } else {
            for (const block of blocks) {
              if (block !== null && typeof block === 'object' && typeof block['text'] === 'string') {
                contentBytes += Buffer.byteLength(block['text'], 'utf8')
              }
            }
          }
          addCategory(target, contentBytes)
          if (isLane && laneBriefBytes < 0 && obj['isMeta'] !== true) laneBriefBytes = contentBytes
        }
        continue
      }
      if (type === 'attachment') {
        addCategory(s.estimated.attachments, lineBytes)
        const att = (obj['attachment'] !== null && typeof obj['attachment'] === 'object' ? obj['attachment'] : {}) as Record<string, unknown>
        const kind = typeof att['type'] === 'string' ? att['type'] : '(untyped)'
        const lane = obj['isSidechain'] === true ? 1 : 0
        const roll = attachmentRollup(attachmentMap, kind)
        roll.injections += 1
        roll.lineBytes += lineBytes
        const fields = ATTACHMENT_VISIBLE_FIELDS[kind]
        if (fields !== undefined) {
          const visibleBytes = fields.reduce((acc, f) => acc + deepStringBytes(att[f]), 0)
          roll.visibleBytes += visibleBytes
          const tokens = visibleBytes > 0 ? estimateTokensFromLength(visibleBytes) : 0
          roll.estTokens += tokens
          if (tokens > 0) pendingReread.push({ kind, tokens, atCall: laneCalls[lane]!, lane })
          let serialized: string
          try {
            serialized = JSON.stringify(fields.map((f) => att[f]))
          } catch {
            serialized = ''
          }
          const previous = lastVisibleByKind.get(kind)
          if (previous !== undefined) {
            if (previous === serialized) roll.repeatedIdentical += 1
            else roll.repeatedChanged += 1
          }
          lastVisibleByKind.set(kind, serialized)
        }
        if (kind === 'hook_success') {
          const command = typeof att['command'] === 'string' ? att['command'] : ''
          const origin: HookOutputRollup['origin'] = command.includes('token-goat') || command.includes('token_goat') ? 'token-goat' : isHookLabel(command) ? 'unnamed' : 'other'
          if (origin === 'token-goat') sawTokenGoatHook = true
          const event = typeof att['hookEvent'] === 'string' ? att['hookEvent'] : '(none)'
          const hook = hookRollup(hookMap, origin, event)
          hook.fires += 1
          hook.stdoutBytes += typeof att['stdout'] === 'string' ? Buffer.byteLength(att['stdout'], 'utf8') : 0
          hook.contextBytes += typeof att['content'] === 'string' ? Buffer.byteLength(att['content'], 'utf8') : 0
        }
        continue
      }
      if (type === 'system' || type === 'summary') {
        // A compact boundary evicts the prior conversation from context: settle the reread cost of every attachment pending on this line's lane at the call count reached so far.
        if (obj['subtype'] === 'compact_boundary') {
          flushLane(obj['isSidechain'] === true ? 1 : 0)
          compactEpoch += 1
        }
        addCategory(s.estimated.system, lineBytes)
        continue
      }
      addCategory(s.estimated.otherLocal, lineBytes)
    }
  })()
  void consume.catch(() => {})
  void streamFailure.catch(() => {})
  try {
    await Promise.race([consume, streamFailure])
  } finally {
    rl.close()
    stream.destroy()
  }
  flushLane(0)
  flushLane(1)
  if (sawClaudeCodeShape) s.alreadyReadClaims.transcriptsChecked += 1
  else if (fileLines > 0) s.alreadyReadClaims.transcriptsSkipped += 1
  // Finalize every deny opened in this file: R and nextCall need the file's final perCall count (which is why this waits for end of stream instead of resolving eagerly), editErrorById needs every Edit tool_result in the file to have resolved, and the outcome is computed in the fixed order this module documents (DenyOutcome) so the six buckets partition every deny.
  for (const o of openDenies) {
    if (o.compactEpochAtWindow === null) o.compactEpochAtWindow = compactEpoch
    const windowCalls = o.toolCalls.slice(0, 3)
    let outcome: DenyOutcome
    if (o.compactEpochAtWindow > o.compactEpochAtOpen) {
      outcome = 'compacted'
    } else if (windowCalls.some((c) => c.isReadSamePath)) {
      outcome = 'retried'
    } else if (windowCalls.some((c) => c.isSurgicalSamePath)) {
      outcome = 'substituted'
    } else if (windowCalls.some((c) => c.isShellReadSamePath)) {
      outcome = 'shell_read'
    } else if (o.toolCalls.length < 3) {
      outcome = 'unresolved'
    } else {
      outcome = 'abandoned'
    }
    const retriedWithin10 = o.toolCalls.some((c) => c.isReadSamePath)
    const shellReadAmbiguous = windowCalls.some((c) => c.isShellReadAmbiguous)
    const editWithin10 = o.toolCalls.some((c) => c.editCallId !== undefined)
    const editErrorWithin10 = o.toolCalls.some((c) => c.editCallId !== undefined && editErrorById.get(c.editCallId) === true)
    const R = perCall.length - o.callIndexAtDeny
    const nextCall = perCall[o.callIndexAtDeny]
    denyRows.push({
      kind: o.kind,
      withheldBytes: o.withheldBytes,
      R,
      nextCallInputTotal: nextCall?.inputTotal ?? 0,
      nextCallCacheRead: nextCall?.cacheRead ?? 0,
      outcome,
      retriedWithin10,
      shellReadAmbiguous,
      editWithin10,
      editErrorWithin10,
    })
  }
  if (sawTokenGoatHook) {
    s.readInterception.repeatInHookedSessions += fileRepeats
    s.readInterception.repeatFullNoRangeInHookedSessions += fileRepeatsFullNoRange
    s.readInterception.repeatFullNoRangeHookedAfterCompaction += fileRepeatsFullNoRangeAfterCompaction
  }
  if (isLane) {
    // The lane's sibling agent-<id>.meta.json carries agentType (plus parentAgentId, toolUseId, spawnDepth): the typed-vs-unrestricted key the lane file itself lacks.
    let agentType = '(none)'
    try {
      const meta = JSON.parse(fs.readFileSync(filePath.replace(/\.jsonl$/i, '.meta.json'), 'utf8')) as Record<string, unknown>
      if (typeof meta['agentType'] === 'string' && meta['agentType'] !== '') agentType = meta['agentType']
    } catch {
      // No meta file (older harness) or unparseable: keep '(none)'.
    }
    laneObservations.push({ firstPrefixTokens: laneFirstPrefix, calls: fileCalls, briefBytes: Math.max(0, laneBriefBytes), agentType })
  }
  coldFile.end()
  const callCount = perCall.length
  for (let i = 0; i < callCount; i++) {
    const call = perCall[i]!
    const d = s.positionDeciles[Math.min(9, Math.floor((i * 10) / callCount))]!
    d.apiCalls += 1
    d.inputTokens += call.inputTotal
    d.cacheReadTokens += call.cacheRead
    d.outputTokens += call.output
  }
}

/** Lazily create the per-tool rollup row. Calls are counted at tool_use time; result bytes attach later at tool_result time (a result whose tool_use was never seen counts one call under '(unknown)'). */
function toolRollup(toolMap: Map<string, ToolRollup>, name: string): ToolRollup {
  let roll = toolMap.get(name)
  if (roll === undefined) {
    roll = { name, calls: 0, resultBytes: 0, resultEstTokens: 0 }
    toolMap.set(name, roll)
  }
  return roll
}

function attachmentRollup(attachmentMap: Map<string, AttachmentKindRollup>, kind: string): AttachmentKindRollup {
  let roll = attachmentMap.get(kind)
  if (roll === undefined) {
    roll = { kind, injections: 0, lineBytes: 0, visibleBytes: 0, estTokens: 0, rereadTokens: 0, billedEquivTokens: 0, repeatedIdentical: 0, repeatedChanged: 0 }
    attachmentMap.set(kind, roll)
  }
  return roll
}

/** Whether a recorded hook command is only the host's label for the hook (`command hook 1`, or nothing at all) and not a command line, so nothing says which program ran. */
function isHookLabel(command: string): boolean {
  return command === '' || /^command hook \d+$/.test(command)
}

function hookRollup(hookMap: Map<string, HookOutputRollup>, origin: HookOutputRollup['origin'], event: string): HookOutputRollup {
  const key = `${origin}|${event}`
  let roll = hookMap.get(key)
  if (roll === undefined) {
    roll = { origin, event, fires: 0, stdoutBytes: 0, contextBytes: 0 }
    hookMap.set(key, roll)
  }
  return roll
}

/** Median of a numeric array; 0 for an empty array (matches this file's existing mean()/median-style helpers). Sorts a copy so callers can pass an array they still own. */
function median(arr: number[]): number {
  if (arr.length === 0) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

/** Groups raw per-deny rows by kind and computes the rates/medians the report needs, sorted by count descending. */
function aggregateDenyOutcomes(rows: DenyRawRow[]): DenyOutcomeKindRollup[] {
  const byKind = new Map<string, DenyRawRow[]>()
  for (const r of rows) {
    const bucket = byKind.get(r.kind)
    if (bucket === undefined) byKind.set(r.kind, [r])
    else bucket.push(r)
  }
  const result: DenyOutcomeKindRollup[] = []
  for (const [kind, kindRows] of byKind) {
    const count = kindRows.length
    const rateOf = (outcome: DenyOutcome): number => kindRows.filter((r) => r.outcome === outcome).length / count
    const knownBytes = kindRows.map((r) => r.withheldBytes).filter((b): b is number => b !== null)
    result.push({
      kind,
      count,
      compactedRate: rateOf('compacted'),
      retriedRate: rateOf('retried'),
      substitutedRate: rateOf('substituted'),
      shellReadRate: rateOf('shell_read'),
      unresolvedRate: rateOf('unresolved'),
      abandonedRate: rateOf('abandoned'),
      retriedWithin10Rate: kindRows.filter((r) => r.retriedWithin10).length / count,
      medianWithheldBytes: knownBytes.length === 0 ? null : median(knownBytes),
      withheldBytesUnknownFraction: (count - knownBytes.length) / count,
      medianR: median(kindRows.map((r) => r.R)),
      medianNextCallInputTotal: median(kindRows.map((r) => r.nextCallInputTotal)),
      medianNextCallCacheRead: median(kindRows.map((r) => r.nextCallCacheRead)),
      shellReadAmbiguousCount: kindRows.filter((r) => r.shellReadAmbiguous).length,
      editWithin10Count: kindRows.filter((r) => r.editWithin10).length,
      editErrorWithin10Count: kindRows.filter((r) => r.editErrorWithin10).length,
    })
  }
  return result.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
}

// ---- entry point -------------------------------------------------------------

/** Snapshots every accumulator auditOneFile writes to and returns the function that rolls them back (the append-only arrays are truncated, the rest restored from a deep copy). */
export function checkpointAudit(summary: SessionAuditSummary, maps: Map<string, object>[], arrays: unknown[][], toolErrorAcc: ToolErrorAccumulator, coldGapAcc?: ColdGapAccumulator, seenIds?: Map<string, Set<string>>): () => void {
  const savedSummary = structuredClone(summary)
  const savedMaps = maps.map((m) => structuredClone([...m]))
  const lengths = arrays.map((a) => a.length)
  const restoreErrors = toolErrorAcc.checkpoint()
  const restoreColdGap = coldGapAcc?.checkpoint()
  const seenSizes = seenIds === undefined ? undefined : new Map([...seenIds].map(([k, v]) => [k, v.size]))
  return () => {
    if (seenIds !== undefined && seenSizes !== undefined) {
      for (const [k, set] of [...seenIds]) {
        const size = seenSizes.get(k)
        if (size === undefined) seenIds.delete(k)
        else [...set].slice(size).forEach((id) => set.delete(id))
      }
    }
    Object.assign(summary, savedSummary)
    maps.forEach((m, i) => {
      m.clear()
      for (const [k, v] of savedMaps[i]!) m.set(k, v)
    })
    arrays.forEach((a, i) => {
      a.length = lengths[i]!
    })
    restoreErrors()
    restoreColdGap?.()
  }
}

/** Stream every transcript under the corpus root and aggregate the audit. Throws (message suitable for CliError wrapping) when the corpus root does not exist or contains no transcripts, so an empty corpus can never render as a populated-but-zero report. */
export async function auditSessionCorpus(opts: SessionAuditOptions = {}): Promise<SessionAuditSummary> {
  const corpusDir = path.resolve(opts.dir ?? defaultCorpusDir())
  if (!fs.existsSync(corpusDir)) {
    throw new Error(`session corpus directory not found: ${echoedValue(corpusDir)}`)
  }
  const windowDays = opts.windowDays ?? 0
  // A host-denied transcript is skipped with one omitted line, so no count or label of it reaches the report.
  const allFiles = dropDeniedRows(listCorpusTranscripts(corpusDir), (file) => file)
  if (allFiles.length === 0) {
    throw new Error(`no .jsonl session transcripts found under ${corpusDir}`)
  }
  const files = windowDays === 0 ? allFiles : modifiedSince(allFiles, Date.now() - windowDays * MS_PER_DAY)
  if (files.length === 0) {
    throw new Error(`no .jsonl session transcripts under ${corpusDir} were modified in the last ${windowDays} days`)
  }
  const started = Date.now()
  const summary: SessionAuditSummary = {
    corpusDir,
    filesScanned: 0,
    filesFailed: 0,
    lines: 0,
    parseFailedLines: 0,
    totalBytes: 0,
    runtimeMs: 0,
    measured: emptyMeasured(),
    measuredSidechain: emptyMeasured(),
    alreadyReadClaims: { transcriptsChecked: 0, transcriptsSkipped: 0, checked: 0, falseClaims: 0, uncheckedNoPath: 0, unmarkedMatches: 0, examples: [] },
    estimated: {
      userTurns: emptyCategory(),
      toolResults: emptyCategory(),
      assistantText: emptyCategory(),
      assistantThinking: emptyCategory(),
      toolUseInputs: emptyCategory(),
      attachments: emptyCategory(),
      harnessMeta: emptyCategory(),
      system: emptyCategory(),
      otherLocal: emptyCategory(),
    },
    calibration: { modelVisibleBytes: 0, estimatedTokens: 0, measuredFirstWriteTokens: 0, relativeError: 0, bytesPerMeasuredToken: 0 },
    tools: [],
    attachmentKinds: [],
    hookOutputs: [],
    positionDeciles: Array.from({ length: 10 }, (_, i) => ({ decile: i + 1, apiCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 })),
    sidechainLanes: { laneFiles: 0, lanesWithUsage: 0, meanFirstCallPrefixTokens: 0, medianFirstCallPrefixTokens: 0, p90FirstCallPrefixTokens: 0, meanCallsPerLane: 0, meanBriefBytes: 0, prefixBilledEquivTokens: 0 },
    laneAgentTypes: [],
    readInterception: { readResults: 0, divertedByMarker: 0, divertedBytes: 0, fullServesOver10k: 0, fullServeBytesOver10k: 0, fullServesFirstRead: 0, fullServesRepeat: 0, repeatBytes: 0, repeatWithRange: 0, repeatFullNoRange: 0, repeatInHookedSessions: 0, repeatFullNoRangeInHookedSessions: 0, repeatFullNoRangeHookedAfterCompaction: 0, fullServesPathUnknown: 0 },
    bashInterception: { bashResults: 0, markedByFilter: 0, markedBytes: 0, smallUntouched: 0, smallUntouchedBytes: 0, untouched: 0, untouchedBytes: 0, untouchedEstTokens: 0, untouchedRereadTokens: 0, untouchedBilledEquivTokens: 0, untouchedHeads: [] },
    shellCommands: { calls: 0, commands: 0, meanCommandsPerCall: null },
    denyOutcomes: [],
    editErrorBaseline: { totalEdits: 0, totalErrors: 0, rate: 0 },
    lineTypes: {},
    omissionMarkers: { fires: 0, linesOmitted: 0 },
    windowDays,
    toolErrors: { byTool: [], byModel: [], unknownPrefixes: [] },
    coldGap: emptyColdGapCensus(),
  }
  const coldGapAcc = newColdGapAccumulator()
  // Loaded here rather than at the top: the classifier behind it pulls in the Bash command parser, which the CLI's eager startup set otherwise never needs.
  const toolErrorAcc = (await import('./tool_error_census.js')).newToolErrorAccumulator()
  const toolMap = new Map<string, ToolRollup>()
  const attachmentMap = new Map<string, AttachmentKindRollup>()
  const hookMap = new Map<string, HookOutputRollup>()
  const laneObservations: LaneObservation[] = []
  const bashHeadMap = new Map<string, BashHeadRollup>()
  const denyRows: DenyRawRow[] = []
  // One set of message ids per project folder: a forked session copies its parent's lines, and an id counts once.
  const seenByProject = new Map<string, Set<string>>()
  for (const file of files) {
    const projectKey = path.relative(corpusDir, file).split(/[\\/]/)[0] ?? ''
    const projectSeen = seenByProject.get(projectKey) ?? new Set<string>()
    seenByProject.set(projectKey, projectSeen)
    // A file that throws partway has already added its earlier lines to every accumulator; put them all back so an unreadable file contributes nothing.
    const restore = checkpointAudit(summary, [toolMap, attachmentMap, hookMap, bashHeadMap], [laneObservations, denyRows], toolErrorAcc, coldGapAcc, seenByProject)
    try {
      await auditOneFile(file, summary, toolMap, attachmentMap, hookMap, laneObservations, bashHeadMap, denyRows, toolErrorAcc, coldGapAcc, projectSeen)
      summary.filesScanned += 1
    } catch {
      restore()
      summary.filesFailed += 1
    }
  }
  const withUsage = laneObservations.filter((l) => l.firstPrefixTokens !== null)
  const prefixes = withUsage.map((l) => l.firstPrefixTokens as number).sort((a, b) => a - b)
  const mean = (arr: number[]): number => (arr.length === 0 ? 0 : Math.round(arr.reduce((a, b) => a + b, 0) / arr.length))
  summary.sidechainLanes = {
    laneFiles: laneObservations.length,
    lanesWithUsage: withUsage.length,
    meanFirstCallPrefixTokens: mean(prefixes),
    medianFirstCallPrefixTokens: prefixes.length === 0 ? 0 : prefixes[Math.floor(prefixes.length / 2)]!,
    p90FirstCallPrefixTokens: prefixes.length === 0 ? 0 : prefixes[Math.min(prefixes.length - 1, Math.floor(prefixes.length * 0.9))]!,
    meanCallsPerLane: mean(withUsage.map((l) => l.calls)),
    meanBriefBytes: mean(withUsage.map((l) => l.briefBytes)),
    prefixBilledEquivTokens: Math.round(withUsage.reduce((acc, l) => acc + (l.firstPrefixTokens as number) * (CACHE_WRITE_MULTIPLIER + CACHE_READ_MULTIPLIER * Math.max(0, l.calls - 1)), 0)),
  }
  const byType = new Map<string, LaneObservation[]>()
  for (const l of laneObservations) {
    const bucket = byType.get(l.agentType)
    if (bucket === undefined) byType.set(l.agentType, [l])
    else bucket.push(l)
  }
  summary.laneAgentTypes = [...byType.entries()].map(([agentType, obs]) => {
    const typed = obs.filter((l) => l.firstPrefixTokens !== null).map((l) => l.firstPrefixTokens as number).sort((a, b) => a - b)
    return { agentType, lanes: obs.length, lanesWithUsage: typed.length, meanFirstCallPrefixTokens: mean(typed), medianFirstCallPrefixTokens: typed.length === 0 ? 0 : typed[Math.floor(typed.length / 2)]! }
  }).sort((a, b) => b.lanes - a.lanes || a.agentType.localeCompare(b.agentType))
  summary.bashInterception.untouchedBilledEquivTokens = Math.round(CACHE_WRITE_MULTIPLIER * summary.bashInterception.untouchedEstTokens + CACHE_READ_MULTIPLIER * summary.bashInterception.untouchedRereadTokens)
  summary.bashInterception.untouchedHeads = [...bashHeadMap.values()].sort((a, b) => b.bytes - a.bytes || b.results - a.results || a.head.localeCompare(b.head))
  summary.shellCommands.meanCommandsPerCall = summary.shellCommands.calls === 0 ? null : summary.shellCommands.commands / summary.shellCommands.calls
  summary.tools = [...toolMap.values()].sort((a, b) => b.resultBytes - a.resultBytes || a.name.localeCompare(b.name))
  for (const roll of attachmentMap.values()) {
    roll.billedEquivTokens = Math.round(CACHE_WRITE_MULTIPLIER * roll.estTokens + CACHE_READ_MULTIPLIER * roll.rereadTokens)
  }
  summary.attachmentKinds = [...attachmentMap.values()].sort((a, b) => b.billedEquivTokens - a.billedEquivTokens || b.injections - a.injections || a.kind.localeCompare(b.kind))
  summary.hookOutputs = [...hookMap.values()].sort((a, b) => b.contextBytes - a.contextBytes || b.fires - a.fires || a.origin.localeCompare(b.origin) || a.event.localeCompare(b.event))
  summary.denyOutcomes = aggregateDenyOutcomes(denyRows)
  summary.editErrorBaseline.rate = summary.editErrorBaseline.totalEdits === 0 ? 0 : summary.editErrorBaseline.totalErrors / summary.editErrorBaseline.totalEdits
  summary.calibration = computeCalibration(summary.estimated, summary.measured)
  summary.toolErrors = toolErrorAcc.finish()
  summary.coldGap = coldGapAcc.finish({ cacheWrite: CACHE_WRITE_MULTIPLIER, cacheWrite1h: COLD_WRITE_MULTIPLIER_1H, cacheRead: CACHE_READ_MULTIPLIER })
  summary.runtimeMs = Date.now() - started
  return summary
}
