/** Token-savings telemetry: record and aggregate stats in the stats table. Stats are stored as rows in the ``stats`` table of each per-project SQLite DB by hooks_common.record_stat(). This module reads those rows back and aggregates them by event kind; stats_report.ts formats them for display. Public API: - summarize(windowDays?) — load all stat rows from the global DB and return a StatsSummary with aggregations by kind, day, source, and command. `by_project` is always `[]`: the `stats` table (see GLOBAL_SCHEMA_SQL below) has no project-identifying column to aggregate by, so this dimension was never wired up. The field is kept on StatsSummary/the `--json` output for compatibility with callers that may depend on its presence, not because it carries data. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SqliteDatabase } from './sqlite_driver.js'
import Database from './sqlite_driver.js'
import { closeTelemetryDb } from './db.js'
import { getDb, getTelemetryDb, isReadOnlyDb, pauseTelemetryAfterBusy, SHORT_WRITE_BUSY_TIMEOUT_MS, telemetryPausedError, telemetryWritesPaused, withHookDbWaits, writeMarkDirFor } from './db.js'
import { isLockContention, keepNewestHalf, recordLockHolders, withDbWriteMark } from './db_write_marks.js'
import type { LockHolderSummary } from './db_write_marks.js'
import { dataDir, dataDirForHome } from './constants.js'
import { VERSION } from './version.js'
import type { ContentClass } from './token_estimate.js'
import { creditDivisor } from './token_estimate.js'
import { registerReset } from './reset.js'
import { getHarnessName } from './bridges/registry.js'
import { countNoun, ensureDirSync, extractErrorMessage } from './util.js'
import { displaySafeText } from './paths.js'
import { RESIDENT_TAIL_MAX_BYTES } from './resident_context.js'
import { hideErrorText, redactSecrets } from './secret_redact.js'

interface StatsBucket {
  events: number
  bytes_saved: number
  tokens_saved: number
}

interface DayRow extends StatsBucket {
  date: string
}

interface ProjectRow extends StatsBucket {
  project_hash: string
  project_root: string
}

interface CommandRow extends StatsBucket {
  command: string
}

export interface StatsSummary {
  total_events: number
  total_bytes_saved: number
  total_tokens_saved: number
  /** Hook latency rows (`hook:*`, one per hook call): counted here, outside every event total and bucket. */
  hook_calls: number
  /** How many days `hook_calls` can cover: the window, or the kept days when the window is longer (see {@link HOOK_STATS_RETENTION_DAYS}). */
  hook_calls_days_counted: number
  /** Hints shown, observable and judged not followed (`displayed=1 AND observable=1 AND resolved=1 AND acted_on=0` in hint_emissions) in the window; followed, suppressed and still-pending rows are not in it. Undefined when the ledger cannot be read, which is not the same as none. */
  hints_ignored?: number
  by_kind: Record<string, StatsBucket>
  by_day: DayRow[]
  by_project: ProjectRow[]
  by_source: Record<string, StatsBucket>
  by_command: CommandRow[]
  /** Savings split by the AI harness the hook fired under, so "token-goat saved 1.1 Gt" can be asked per harness instead of only in aggregate. Rows written before this column existed carry no harness and are bucketed under {@link HARNESS_UNRECORDED} rather than being attributed to whichever harness happens to be running now -- an unmeasured row is not a measured zero, and folding it into a real harness would overstate that harness's share. */
  by_harness: Record<string, StatsBucket>
  /** Totals for kinds whose recorded number is a count rather than a token quantity, keyed by kind. Reported here instead of in the token columns so a count is never summed into a token total; see {@link COUNT_ONLY_KINDS}. Absent kinds simply had no rows in the window. */
  counts: Record<string, number>
  /** Generic bash filter runs by command head: counts, not savings, outside every event total. */
  generic_heads: Record<string, number>
  /** Totals split by the `tg_version` that wrote each row, so a headline `total_tokens_saved` spanning rows priced under different pricing-formula eras (a divisor change, a new kind, a fixed baseline) is never presented as a single commensurable number without disclosure. Rows written before the `tg_version` column existed, or by a build where it failed to record, are bucketed under {@link PRICING_VERSION_UNRECORDED} rather than attributed to the version running now -- exactly the same reasoning `HARNESS_UNRECORDED` already applies to `by_harness`. `hasMixedPricingEras` reduces this to the one boolean callers actually need: whether the sum above is safe to show unqualified. */
  by_pricing_version: Record<string, StatsBucket>
  window_days: number
  /** Why the three headline totals above cannot be trusted, or null when every source behind them was read. Set when `stats_daily_rollup` exists but cannot be read (the totals then omit every rolled-up day, so they are a smaller number than the truth rather than a measurement) and when `global.db` does not exist. The totals above still hold the numbers that were read; a renderer prints `unknown (<reason>)` and `stats --json` publishes `null` in their place, so a failed read never looks like a measured zero. */
  totals_unknown_reason: string | null
  /** True when `global.db` does not exist, so nothing has been recorded or the data directory is not the one that was written to. Distinguishes that from a readable database holding no rows, which is a genuine zero. */
  db_missing: boolean
  /** The out-of-band record of `recordStat` writes that never reached `global.db` (see {@link recordStatWriteFailure}), or null when the log is absent. A gap in the numbers above is explained by this, and nothing else says so. */
  write_failures: StatsWriteFailures | null
  /** Who held global.db's write lock when a stats write failed on it, from lock-holders.log (see db_write_marks.ts), or null when no failure in the window was logged there. A holder counted under "unmarked" is a hook or a writer that does not mark. */
  lock_holders: LockHolderSummary | null
}

/** What stats-write-failed.log holds: how many failures were logged (throttled, so a floor, not a total), when the latest was logged and its reason. `count` is null when the log exists but could not be read. */
export interface StatsWriteFailures {
  count: number | null
  /** True when the log was larger than the read window, so `count` covers only its tail and the real number is higher. */
  count_is_lower_bound: boolean
  latest_at: string | null
  latest_reason: string
}

/** Bucket for stat rows that predate the `harness` column. Deliberately not a harness name: it marks the absence of a measurement, and any renderer showing it must not let it read as one. */
export const HARNESS_UNRECORDED = 'unrecorded (pre-2.8.1)'

/** Same role as {@link HARNESS_UNRECORDED}, for `tg_version`: marks a row written before that column existed (or that failed to record it) rather than the empty string or the running version. */
export const PRICING_VERSION_UNRECORDED = 'unrecorded (pre-tg_version column)'

/** True when {@link StatsSummary.by_pricing_version} spans more than one key -- i.e. `total_tokens_saved` sums rows priced under more than one formula era and must be disclosed as such rather than shown as a single authoritative figure. A summary with zero rows, or rows from exactly one version, is not mixed. */
export function hasMixedPricingEras(summary: Pick<StatsSummary, 'by_pricing_version'>): boolean {
  return Object.keys(summary.by_pricing_version).length > 1
}

export const SOURCE_IMAGE = 'image'
export const SOURCE_HINT = 'hint'
export const SOURCE_READ = 'read'
export const SOURCE_BASH = 'bash'
export const SOURCE_WEB = 'web'
export const SOURCE_MCP = 'mcp'
export const SOURCE_SKILL = 'skill'
export const SOURCE_CONTENT = 'content'
export const SOURCE_OTHER = 'other'

/** Kinds whose third `recordStat` argument is a COUNT, not a number of tokens. There is one, and it is the reason this set exists rather than a comment: `secret_redacted` passes the number of redaction placeholders it emitted, because the row has no other numeric slot to put it in. That is fine as a per-kind figure and wrong the moment it is added to anything: a count of placeholders summed into `total_tokens_saved` puts a unit-less quantity inside the one headline number this project asks to be believed, which is the same defect class as pricing an image in bytes -- a credit in a unit that does not bill. The codebase had already reached half of this conclusion: `secret_redacted` is deliberately left out of the renderer's kind groups because "a redaction removes secret bytes, it does not save a read". That reasoning stopped at grouping and never reached aggregation, so the display hid the figure while the total kept adding it. {@link summarize} now routes these kinds into {@link StatsSummary.counts} and contributes zero tokens to every aggregate, so no bucket, day, source, command or harness carries it either. */
export const COUNT_ONLY_KINDS: ReadonlySet<string> = new Set(['secret_redacted'])

/** Tokens to credit for `bytes` of text removed from what reaches the model. One function because the divisor is an assumption, and an assumption spelled out at each of forty callsites drifts without anyone noticing. It drifted here: `bash_compress:generic` credited itself through `estimateTokensFromLength`, which divides by three rather than four, so one kind was booked roughly a third richer than every sibling inside a column that sums them all. On real data that was 469,422 tokens over 520 events. Four, not three, and deliberately the more conservative of the two. `estimateTokensFromLength` is an overflow guard's estimator, where over-estimating is the safe direction because the cost of guessing low is blowing a budget. A saving is the mirror: over-estimating credits work that was never done, so the safe direction reverses and the larger number is the wrong one to reach for. Neither figure is a real tokenizer, and this is text only -- an image is billed in 28x28 pixel patches and must go through `visionTokens` instead. */
export function savedTokensFromBytes(bytes: number, cls: ContentClass = 'text'): number {
  return Math.round(Math.max(0, bytes) / creditDivisor(cls))
}

const KIND_TO_SOURCE: Record<string, string> = {
  image_shrink: SOURCE_IMAGE,
  image_shrink_cache_hit: SOURCE_IMAGE,
  image_shrink_skipped: SOURCE_IMAGE,
  image_shrink_over_pixel_limit: SOURCE_IMAGE,
  image_ocr: SOURCE_IMAGE,
  webfetch_image: SOURCE_IMAGE,
  gdrive_image: SOURCE_IMAGE,
  session_hint: SOURCE_HINT,
  session_hint_suppressed: SOURCE_HINT,
  // The deferred walk guard failed to load, so a hook allowed every walk; SOURCE_OTHER since nothing was saved.
  walk_guard_load_failed: SOURCE_OTHER,
  // A guessed flag that option_intent.ts ran as the real one or answered with the corrected command (detail: command and the guessed flags).
  cli_option_alias: SOURCE_HINT,
  // The evidence receipt appended to a subagent report that carries a red flag (agent_receipt.ts), recorded at (0, 0): it saves nothing and is an advisory, so it counts as a hint fired.
  agent_receipt: SOURCE_HINT,
  diff_hint: SOURCE_HINT,
  evidence_cache_hit: SOURCE_HINT,
  structured_file_hint: SOURCE_HINT,
  predictive_prefetch_hit: SOURCE_HINT,
  grep_dedup_hint: SOURCE_HINT,
  glob_dedup_hint: SOURCE_HINT,
  write_rewrite_hint: SOURCE_HINT,
  // hooks_write.ts's partial-view guard (hints.write_blind_drop): a placeholder line or a blind whole-file overwrite, booked at 0 bytes / 0 tokens because the guard prevents a loss rather than saving output.
  write_blind_drop: SOURCE_HINT,
  // hooks_write.ts's sibling-copy advice (hints.write_sibling_copy): a new file that is mostly an existing sibling, booked at 0 bytes / 0 tokens because the advice can be ignored.
  write_sibling_copy: SOURCE_HINT,
  // edit_callers_hint.ts (hints.edit_callers): the callers of a symbol whose signature line an Edit changes, booked at 0 bytes / 0 tokens because the advice can be ignored.
  edit_callers_hint: SOURCE_HINT,
  websearch_dedup_hint: SOURCE_HINT,
  large_file_hint_followed: SOURCE_HINT,
  large_file_hint_ignored: SOURCE_HINT,
  read_count_deny: SOURCE_HINT,
  read_served_deny: SOURCE_HINT,
  // hooks_read.ts's subagent first-read markdown deny (hints.subagent_markdown_first_read_deny, off by default). Always recorded at 0 bytes / 0 tokens: no first-read deny of this shape exists in the transcript corpus, so its abandoned/substituted/shell-read/retried rates are unknown and can only be borrowed from the re-read heading-tree census. Booking withheld bytes against borrowed rates would claim a saving this path cannot back up. The kind exists to make the intervention countable in session-audit, not to claim a win.
  subagent_markdown_first_read_deny: SOURCE_HINT,
  // hooks_agent_spawn.ts's scoped-spawn deny (hints.agent_scoped_spawn_deny, off by default). Recorded at 0 bytes / 0 tokens: the lane prefix a redirected spawn avoids depends on which agent the retry picks, if any, and nothing in the hook can observe that, so booking a saving here would be a guess.
  agent_scoped_spawn_deny: SOURCE_HINT,
  // hooks_grep.ts's inlined-symbol Grep deny (hints.inline_symbol_body, off by default). Recorded at 0 bytes / 0 tokens: whether the inlined body saved the follow-up `read` turn is exactly what session-audit's deny census has to measure first, so no saving is booked here.
  inline_symbol_body_deny: SOURCE_HINT,
  // A measurement booked beside every whole-file re-read deny in hooks_read.ts: which branch fired and whether the refused file still held what the session last read (detail `branch=… identity=identical|changed|unknown basis=snapshot|stat|none edited=0|1`). SOURCE_OTHER, not SOURCE_HINT: stats_report.ts counts SOURCE_HINT events as hints fired, and this row is a second record of a deny its sibling session_hint or read_count_deny row already counts.
  reread_deny_identity: SOURCE_OTHER,
  // A measurement booked by postEditHandler when an edit lands on a file whose last Read in the session handed over only part of it (detail `last_read=outline|skeleton|fold|truncated|partial tool=<name>`), from the record read_shape.ts keeps. Zero bytes: it saves nothing, it counts edits composed from a partial view.
  edit_after_fold: SOURCE_OTHER,
  read_replacement: SOURCE_READ,
  section_replacement: SOURCE_READ,
  symbol_read: SOURCE_READ,
  section_read: SOURCE_READ,
  stub_view: SOURCE_READ,
  symbol_lookup: SOURCE_READ,
  semantic_search: SOURCE_READ,
  map_lookup: SOURCE_READ,
  changed_lookup: SOURCE_READ,
  outline: SOURCE_READ,
  exports: SOURCE_READ,
  imports: SOURCE_READ,
  dep_docs: SOURCE_READ,
  csv_query: SOURCE_READ,
  csv_profile: SOURCE_READ,
  pdf_extract: SOURCE_READ,
  pdf_locate: SOURCE_READ,
  pdf_outline: SOURCE_READ,
  pdf_meta: SOURCE_READ,
  xlsx_sheets: SOURCE_READ,
  xlsx_head: SOURCE_READ,
  xlsx_range: SOURCE_READ,
  xlsx_query: SOURCE_READ,
  xlsx_columns: SOURCE_READ,
  pptx_outline: SOURCE_READ,
  pptx_slide: SOURCE_READ,
  pptx_notes: SOURCE_READ,
  pptx_text: SOURCE_READ,
  docx_outline: SOURCE_READ,
  docx_tables: SOURCE_READ,
  docx_text: SOURCE_READ,
  transcript_outline: SOURCE_READ,
  transcript: SOURCE_READ,
  video_chapters: SOURCE_READ,
  image_meta: SOURCE_READ,
  image_text: SOURCE_READ,
  coverage_report_gaps: SOURCE_READ,
  json_query: SOURCE_READ,
  json_outline: SOURCE_READ,
  yaml_query: SOURCE_READ,
  yaml_outline: SOURCE_READ,
  xml_query: SOURCE_READ,
  xml_outline: SOURCE_READ,
  html_query: SOURCE_READ,
  html_outline: SOURCE_READ,
  openapi_op: SOURCE_READ,
  openapi_outline: SOURCE_READ,
  zip_list: SOURCE_READ,
  zip_read: SOURCE_READ,
  sqlite_query: SOURCE_READ,
  sqlite_schema: SOURCE_READ,
  sqlite_tables: SOURCE_READ,
  conflicts: SOURCE_READ,
  brief_view: SOURCE_READ,
  session_outline: SOURCE_READ,
  session_slice: SOURCE_READ,
  gdrive_sections: SOURCE_READ,
  pr_slice: SOURCE_READ,
  compact_doc: SOURCE_READ,
  note_read: SOURCE_READ,
  note_list: SOURCE_READ,
  // note-add is a write (like insert-section/replace, which record no stat at all -- neither has a "full source it replaces" savings concept). It still gets an event-only entry here (no bytesSaved/tokensSaved argument, same as skill_load) purely so `token-goat note-add` usage is visible in `token-goat stats --full` at all -- SOURCE_OTHER, not SOURCE_READ, since it is not a token-savings substitute for a read.
  note_write: SOURCE_OTHER,
  web_fetch: SOURCE_WEB,
  injection_detected: SOURCE_WEB,
  skill_load: SOURCE_SKILL,
  skill_oversized_first_load: SOURCE_SKILL,
  // Cold first load of an oversized skill where preSkillHandler inlined the compact slice in its reply instead of pointing at `skill-body --compact`. Unlike its skill_oversized_first_load sibling (event-only, 0 bytes -- the pointer deny saves nothing by itself, the follow-up command does) this one records real savings: the full body never landed, the slice did, so bytesSaved is body minus slice.
  skill_compact_inlined: SOURCE_SKILL,
  // Cold first load of an oversized skill with no compact marker at all, where preSkillHandler inlined a heading tree in its reply instead of letting the whole body fall through. Same shape as skill_compact_inlined: real savings, bytesSaved is body minus the rendered tree.
  skill_heading_tree_inlined: SOURCE_SKILL,
  secret_redacted: SOURCE_OTHER,
  // Fail-soft diagnostic counters from hooks_edit.ts: they record that a side task threw, never a byte saving, so "other" is the right home. Listed explicitly rather than left to kindToSource()'s fallback so the registration guard can tell a deliberate placement from an unregistered kind.
  dirty_queue_append_failed: SOURCE_OTHER,
  worker_healthcheck_failed: SOURCE_OTHER,
  known_root_record_failed: SOURCE_OTHER,
  // Same fail-soft shape, from hooks_session_start.ts's reconcileNote: a thrown reconcile sweep must not block session start, but it also must not vanish silently, so the catch that swallows it records why instead of returning null with nothing recorded.
  reconcile_note_failed: SOURCE_OTHER,
  // Same fail-soft shape, from hooks_session_start.ts's startNotes: a failed project-notes read starts the session without notes, and must not vanish silently.
  project_notes_failed: SOURCE_OTHER,
  // Fail-soft counter from hook_watchdog.ts's worker error listener: records a failure, never a saving.
  hook_watchdog_worker_error: SOURCE_OTHER,
  // A session start the Copilot shim answered with `{}` after its deadline, delivered on the first tool call instead (hooks_session.ts pendingContextHandler). A census of how often a slow machine needed the deferral, always recorded at (0, 0): the text was owed, not saved.
  session_start_deferred: SOURCE_OTHER,
  // Measurement of what a compaction produced (hooks_compact.ts postCompactHandler): summary size and how many manifest paths survived into it. SOURCE_OTHER and always recorded at (0, 0) -- the summary was written whether or not token-goat was watching, so there is no counterfactual in which those bytes were saved. Filing it anywhere with a savings total would credit token-goat for the whole summary, which is the accounting mistake this registry exists to prevent.
  compact_summary: SOURCE_OTHER,
  // One row per failed tool call the post_tool_use_failure hook sees (hooks_tool_failure.ts), with its tool_error_class.ts verdict in `detail` so failure rates by reason accumulate going forward. A measurement at (0, 0): a failure saves nothing.
  tool_failure: SOURCE_OTHER,
  // Envelope compaction of an oversized subagent report (hooks_agent_spawn.ts). SOURCE_CONTENT, not SOURCE_HINT: the handler's sibling session_hint entry is advisory (it only appends a recall pointer and genuinely saves nothing), whereas this kind records a real rewrite with real bytes removed, so filing it under the advisory bucket would understate the compaction and repeat the zero-savings desync this registry keeps getting bitten by.
  agent_report_compact: SOURCE_CONTENT,
  // Decline counterpart to agent_report_compact: the fence-collapse net-benefit gate ran and found at least one over-long fence, but declined to rewrite because net savings did not clear the notice cost. Always recorded at (0, 0) -- see the recordStat call site -- so it never contributes to any savings total; it exists purely to make gate hit-rate and near-misses visible instead of the decline being invisible.
  agent_report_compact_declined: SOURCE_CONTENT,
  content_compress: SOURCE_CONTENT,
  // Kept so old rows still read: the plan echo collapse hook that recorded this kind was removed; it never acted.
  plan_echo_collapse: SOURCE_CONTENT,

  // Lossless re-layout of Grep content-mode output (hooks_grep.ts foldGrepContentHandler). SOURCE_CONTENT, not SOURCE_HINT, for the same reason as agent_report_compact above: its sibling grep_dedup_hint is advisory and saves nothing directly, whereas this is a real rewrite with real bytes removed. Filing it under the advisory bucket would silently add non-hint savings to hint_stats.ts's savedBytes (which reads by_source[SOURCE_HINT] wholesale) and overstate the hint ledger's net benefit.
  'grep:fold': SOURCE_CONTENT,
  // Lossless re-layout of a large Glob result (hooks_glob.ts foldLargeGlobResult), as grep:fold above.
  'glob:fold': SOURCE_CONTENT,

  // Withholding of already-served stretches from a completed Read (hooks_read_post.ts elideAlreadyServedLines). SOURCE_CONTENT, not SOURCE_HINT, for the same reason as grep:fold above: its siblings read_count_deny and read_served_deny are decisions about whether a read happens at all, whereas this is a rewrite of a result that did happen, with real bytes removed from it. Filing it under the advisory bucket would add non-hint savings to hint_stats.ts's savedBytes, which reads by_source[SOURCE_HINT] wholesale.
  'read:served_elide': SOURCE_CONTENT,
  // Same bucket and same reasoning as read:served_elide directly above: a rewrite of a Read that did happen, with real bytes removed, not an advisory about whether to read at all.
  'read:body_fold': SOURCE_CONTENT,
  // Same bucket and same reasoning as read:body_fold directly above: a coarser sibling rewrite of a large untargeted markdown Read (hooks_read_post.ts foldMarkdownOutline) that replaces the body with a heading tree plus preamble, with real bytes removed, not an advisory about whether to read at all.
  'read:markdown_outline': SOURCE_CONTENT,
  // Same bucket and same reasoning as read:markdown_outline directly above, on source instead of prose: the structural-skeleton replacement of a large untargeted source Read (hooks_read_post.ts foldSourceSkeleton), with real bytes removed, not an advisory about whether to read at all.
  'read:source_skeleton': SOURCE_CONTENT,
  content_retrieve: SOURCE_CONTENT,
  handoff_create: SOURCE_CONTENT,
  handoff_resolve: SOURCE_CONTENT,
}

/** `bash_generic_head:<head>` counts one generic bash filter run; summarize reports it as generic_heads. */
export const GENERIC_HEAD_KIND_PREFIX = 'bash_generic_head:'

/** `hook:<event>` rows are hook latency timings, one per hook call (relay.ts); summarize counts them as hook_calls. */
const HOOK_KIND_PREFIX = 'hook:'

const KIND_PREFIX_TO_SOURCE: Array<[string, string]> = [
  ['bash_compress:', SOURCE_BASH],
  [GENERIC_HEAD_KIND_PREFIX, SOURCE_OTHER],
  ['webfetch:', SOURCE_WEB],
  ['gdrive:', SOURCE_WEB],
  ['mcp:', SOURCE_MCP],
  ['skill_body:', SOURCE_SKILL],
  ['skill_compact:', SOURCE_SKILL],
  ['bashoutput:', SOURCE_BASH],
  ['taskoutput:', SOURCE_CONTENT],
  // Hook wall-clock timing (relay.ts's relayInProcess), one row per invocation, always 0 bytes/0 tokens: it measures token-goat's own overhead, not a saving. See hook_latency.ts's hookLatencyBreakdown() for the dedicated read path and pruneHookStats() below for its own (shorter) retention.
  [HOOK_KIND_PREFIX, SOURCE_OTHER],
  // See recordStaleServed (read_commands.ts).
  ['stale_served:', SOURCE_OTHER],
  // See recordAnswer (answer_router.ts).
  ['answer:', SOURCE_OTHER],
]

/** Every route runAnswer books as `answer:<route>`, each the command its `via:` line names, plus `refused`. The router's `routed()` takes only these, so a new route that is not listed here fails typecheck instead of vanishing from the `answer` row under By Command. */
export const ANSWER_ROUTES = ['symbol', 'callers', 'impact', 'test-for', 'exports', 'imports', 'deps', 'brief', 'refused'] as const
export type AnswerRoute = (typeof ANSWER_ROUTES)[number]

const COMMAND_KINDS: Record<string, Set<string>> = {
  symbol: new Set(['symbol_lookup']),
  // runAnswer's routes and refusals; savings stay on the delegate's own kind.
  answer: new Set(ANSWER_ROUTES.map((r) => `answer:${r}`)),
  read: new Set(['read_replacement']),
  section: new Set(['section_replacement', 'section_read']),
  semantic: new Set(['semantic_search']),
  outline: new Set(['outline']),
  exports: new Set(['exports']),
  imports: new Set(['imports']),
  skeleton: new Set(['stub_view']),
  refs: new Set(['symbol_read']),
  map: new Set(['map_lookup']),
  changed: new Set(['changed_lookup']),
  'dep-docs': new Set(['dep_docs']),
  'csv-query': new Set(['csv_query']),
  'csv-profile': new Set(['csv_profile']),
  'pdf-extract': new Set(['pdf_extract']),
  'pdf-locate': new Set(['pdf_locate']),
  'pdf-outline': new Set(['pdf_outline']),
  'pdf-meta': new Set(['pdf_meta']),
  'xlsx-sheets': new Set(['xlsx_sheets']),
  'xlsx-head': new Set(['xlsx_head']),
  'xlsx-range': new Set(['xlsx_range']),
  'xlsx-query': new Set(['xlsx_query']),
  'xlsx-columns': new Set(['xlsx_columns']),
  'pptx-outline': new Set(['pptx_outline']),
  'pptx-slide': new Set(['pptx_slide']),
  'pptx-notes': new Set(['pptx_notes']),
  'pptx-text': new Set(['pptx_text']),
  'docx-outline': new Set(['docx_outline']),
  'docx-tables': new Set(['docx_tables']),
  'docx-text': new Set(['docx_text']),
  'transcript-outline': new Set(['transcript_outline']),
  transcript: new Set(['transcript']),
  'video-chapters': new Set(['video_chapters']),
  'image-meta': new Set(['image_meta']),
  'image-text': new Set(['image_text']),
  'coverage-report-gaps': new Set(['coverage_report_gaps']),
  'json-query': new Set(['json_query']),
  'json-outline': new Set(['json_outline']),
  'yaml-query': new Set(['yaml_query']),
  'yaml-outline': new Set(['yaml_outline']),
  'xml-query': new Set(['xml_query']),
  'xml-outline': new Set(['xml_outline']),
  'html-query': new Set(['html_query']),
  'html-outline': new Set(['html_outline']),
  'openapi-op': new Set(['openapi_op']),
  'openapi-outline': new Set(['openapi_outline']),
  'zip-list': new Set(['zip_list']),
  'zip-read': new Set(['zip_read']),
  'sqlite-query': new Set(['sqlite_query']),
  'sqlite-schema': new Set(['sqlite_schema']),
  'sqlite-tables': new Set(['sqlite_tables']),
  conflicts: new Set(['conflicts']),
  brief: new Set(['brief_view']),
  'session-outline': new Set(['session_outline']),
  'session-slice': new Set(['session_slice']),
  'gdrive-sections': new Set(['gdrive_sections']),
  'pr-slice': new Set(['pr_slice']),
  'compact-doc': new Set(['compact_doc']),
  'note-add': new Set(['note_write']),
  'note-get': new Set(['note_read']),
  'note-list': new Set(['note_list']),
  'compress-text': new Set(['content_compress']),
  retrieve: new Set(['content_retrieve']),
  'handoff-create': new Set(['handoff_create']),
  'handoff-resolve': new Set(['handoff_resolve']),
  npm: new Set([
    'bash_compress:npm_install',
    'bash_compress:npm_ci',
    'bash_compress:npm_audit',
    'bash_compress:npm_ls',
    'bash_compress:npm_outdated',
    'bash_compress:npx',
  ]),
}

const OVERHEAD_SUFFIX = '_overhead'

export function kindToSource(kind: string): string {
  const src = KIND_TO_SOURCE[kind]
  if (src !== undefined) return src

  if (kind.endsWith(OVERHEAD_SUFFIX)) {
    const base = kind.slice(0, -OVERHEAD_SUFFIX.length)
    const baseSrc = KIND_TO_SOURCE[base]
    if (baseSrc !== undefined) return baseSrc
  }

  for (const [prefix, prefixSrc] of KIND_PREFIX_TO_SOURCE) {
    if (kind.startsWith(prefix)) return prefixSrc
  }

  return SOURCE_OTHER
}

// Formats a Date's local (not UTC) calendar day as YYYY-MM-DD. Stats are bucketed and displayed by the user's wall-clock day, so a UTC-based toISOString() split would push any event recorded after local midnight-minus-UTC-offset into the next day's bucket.
export function toLocalDateKey(d: Date): string {
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Same local-timezone rationale as toLocalDateKey, extended with a wall-clock time-of-day (HH:MM:SS) for timestamp displays that need more than just the calendar day.
export function formatLocalTimestamp(d: Date): string {
  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')
  const seconds = String(d.getSeconds()).padStart(2, '0')
  return `${toLocalDateKey(d)}T${hours}:${minutes}:${seconds}`
}

function zeroBucket(): StatsBucket {
  return { events: 0, bytes_saved: 0, tokens_saved: 0 }
}

function addBucket(bucket: StatsBucket, events: number, bytesSaved: number, tokensSaved: number): void {
  bucket.events += events
  bucket.bytes_saved += bytesSaved
  bucket.tokens_saved += tokensSaved
}

/** Exported so a test can stand up a real `stats` table without restating this DDL, which would then drift from it silently. */
export const GLOBAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  bytes_saved INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  harness TEXT,
  traceparent TEXT,
  tg_version TEXT,
  duration_ms INTEGER,
  tool TEXT,
  queue_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stats_ts ON stats(ts);
CREATE INDEX IF NOT EXISTS idx_stats_kind ON stats(kind);
CREATE INDEX IF NOT EXISTS idx_stats_ts_kind ON stats(ts, kind);
-- Day-granularity rollup of stats rows older than STATS_RETENTION_DAYS -- see
-- rollupAndPruneStats's doc comment for why raw rows are pruned instead of kept forever, and
-- summarize()'s rollup merge for how a --window-days report spanning pruned days still gets a
-- correct total. Deliberately day+kind+harness+tg_version, not day+kind alone: those are exactly
-- the dimensions summarize() breaks totals out by, and collapsing any of them here would make an
-- old --window-days report under-report a breakdown a recent one still shows in full.
CREATE TABLE IF NOT EXISTS stats_daily_rollup (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT '',
  tg_version TEXT NOT NULL DEFAULT '',
  events INTEGER NOT NULL DEFAULT 0,
  bytes_saved INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, harness, tg_version)
);
CREATE INDEX IF NOT EXISTS idx_stats_daily_rollup_day ON stats_daily_rollup(day);
-- Single-row (id=1, same pattern as embedding_provenance in db.ts) throttle so the rollup+prune
-- pass -- an aggregate scan over the whole stats table -- runs at most once per
-- STATS_ROLLUP_INTERVAL_MS regardless of how often recordStat() itself is called (many times a
-- minute during active use).
CREATE TABLE IF NOT EXISTS stats_maintenance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_rollup_ts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS unmapped_tools (
  harness TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  event_name TEXT NOT NULL,
  near_miss TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (harness, tool_name, event_name)
);
CREATE TABLE IF NOT EXISTS stats_flags (
  name TEXT PRIMARY KEY,
  set_ts INTEGER NOT NULL
);
-- One row per semantic query's dense outcome, for semantic --distances. Deliberately no query text: only distances and a project hash, so the ledger cannot leak what was asked. Pruned with the stats table's retention (pruneSemanticQueries).
CREATE TABLE IF NOT EXISTS semantic_queries (
  ts INTEGER NOT NULL,
  project_hash TEXT,
  closest_distance REAL,
  floor_rejected_min REAL,
  weak INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_semantic_queries_ts ON semantic_queries(ts);
CREATE INDEX IF NOT EXISTS idx_semantic_queries_project ON semantic_queries(project_hash, closest_distance);
`

const _globalSchemaApplied = new Set<string>()
// Per request too: a `global.db` deleted between two requests to a resident server comes back empty, and would otherwise never get its tables.
registerReset(() => _globalSchemaApplied.clear(), { perRequest: true })

/** Bring an already-created `global.db` up to the shape {@link GLOBAL_SCHEMA_SQL} describes. `CREATE TABLE IF NOT EXISTS` is a no-op against a table that already exists, so adding a column to the DDL above reaches brand-new databases only. Every database created by an earlier release keeps the old shape, and an INSERT naming the new column then fails on it -- which {@link recordStat} swallows by design, so the visible symptom would be every existing user's telemetry silently stopping. Hence an explicit column add here, and the independent capability check in {@link statsHasHarnessColumn} so a database this function never touched (a caller's injected `_testDb`) degrades to "harness not recorded" instead of "nothing recorded". Unlike the per-project database there is no schema-version stamp on `global.db` to key migrations off, so each step must be individually idempotent: swallow exactly a duplicate-column failure -- the column already being present from the CREATE TABLE on a fresh database -- and rethrow anything else, so a genuine failure is never lost. */
function migrateGlobalSchema(db: SqliteDatabase): void {
  try {
    db.exec('ALTER TABLE stats ADD COLUMN harness TEXT')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
  try {
    db.exec('ALTER TABLE stats ADD COLUMN traceparent TEXT')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
  // Which token-goat wrote this row. Left nullable with no default rather than backfilled with the running version: rows written before this column existed came from an unknown release, and stamping today's version onto them would manufacture a provenance that was never measured -- the same reasoning as hint_emissions.bytes_emitted's deliberate NULL in db.ts. Without it, a change to how a kind computes bytes_saved (such as the counterfactual cap in util.ts's cappedSourceBytesSaved) silently mixes old and new accounting in one column, and no query can separate them after the fact.
  try {
    db.exec('ALTER TABLE stats ADD COLUMN tg_version TEXT')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
  // What the caller actually waited on, in whole milliseconds: relayInProcess's (relay.ts) own end-to-end processing time for a synchronous call, or the Claude Code shim's async-detach marker time for a call the harness stopped waiting on early (see relayInProcess's harnessWaitMs parameter) -- one meaning for every row this column holds, never a mix of the two per row. Nullable: a row from before this column existed, or one written for an event the caller could not time without re-blocking, carries no measurement rather than a manufactured zero.
  try {
    db.exec('ALTER TABLE stats ADD COLUMN duration_ms INTEGER')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
  // Nullable and unbackfilled, as for duration_ms above: an older row gets no guessed tool or queue time.
  try {
    db.exec('ALTER TABLE stats ADD COLUMN tool TEXT')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
  try {
    db.exec('ALTER TABLE stats ADD COLUMN queue_ms INTEGER')
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err
  }
}

// The exact ts range (epoch seconds) a live install measured for the 2026-06-03..06-22 test-isolation leak below -- see pruneTestIsolationLeakRows's doc comment. Bounding the DELETE to this window lets it use the existing index on stats(ts) instead of a full-table LIKE scan, and keeps a real user's own pytest-tempdir or fake/-named path (both are legal content a real session can produce) safe outside it.
const TEST_ISOLATION_LEAK_WINDOW_START_TS = 1780406895
const TEST_ISOLATION_LEAK_WINDOW_END_TS = 1782119331

/** One-time (but idempotent on every call, since the DELETE simply matches nothing once run) cleanup for `stats` rows written by a Python test harness that, before constants.ts's `homeFallbackOrGuard` started refusing to resolve `DATA_DIR` against the real home directory inside a test worker, resolved the real `LOCALAPPDATA`/`global.db` anyway and wrote against it. A live install measured ~6,472 such rows dated 2026-06-03 through 06-22, in `detail` shapes a real session can also produce: a pytest temp directory (`...pytest-of-<user>\pytest-<N>\...`, from `image_shrink`/`large_read_redirect` rows, which a real session touches when reading pytest's own output) or a path containing `/fake/` (from `hint_backoff_suppressed`/`session_hint_suppressed`/`indexed_cat_deny`/`indexed_cat_advisory` rows, which a real project can legitimately have as a directory name). The shape alone is too broad to key a DELETE on, so this narrows to the leak's actual fingerprint: every leaked row has `tg_version IS NULL` (a real row from any release after `tg_version` shipped always carries one) and falls inside the measured `ts` window above, and a real row can only coincidentally match the shape, never both the shape and the fingerprint. Called only from the throttled `maybeRunStatsMaintenance` pass, never from per-process schema setup, since every hook invocation is its own process and an unindexed-by-detail DELETE on every call would take a write lock on the hot path for no further effect once the leak is gone. */
export function pruneTestIsolationLeakRows(db: SqliteDatabase): void {
  try {
    db.prepare(
      `DELETE FROM stats WHERE tg_version IS NULL AND ts BETWEEN ? AND ? AND (detail LIKE '%pytest-of-%' OR detail LIKE '%/fake/%')`,
    ).run(TEST_ISOLATION_LEAK_WINDOW_START_TS, TEST_ISOLATION_LEAK_WINDOW_END_TS)
  } catch {
    // Fail-soft: never block stats maintenance on a cleanup pass (same pattern as pruneHintEmissions below).
  }
}

// Retired Python-era tables that should no longer exist in global.db.
function dropRetiredPythonTables(db: SqliteDatabase): void {
  try {
    db.prepare('DROP TABLE IF EXISTS grep_patterns').run()
    db.prepare('DROP TABLE IF EXISTS miss_patterns').run()
    db.prepare('DROP TABLE IF EXISTS wal_bloat').run()
  } catch {
    // Fail-soft: never block stats maintenance on a cleanup pass.
  }
}

/** Does this database's `stats` table carry the `harness` column? Cached per database handle: on the normal path {@link migrateGlobalSchema} has already run, so this answers `true` once and never queries again. It exists for the path that bypasses `getGlobalDb` entirely -- a caller-supplied `_testDb` -- where guessing wrong turns every write into a swallowed exception. */
const _harnessColumnByDb = new WeakMap<object, boolean>()
export function statsHasHarnessColumn(db: SqliteDatabase): boolean {
  const cached = _harnessColumnByDb.get(db as unknown as object)
  if (cached !== undefined) return cached
  let present: boolean
  try {
    present = (db.prepare('PRAGMA table_info(stats)').all() as { name?: string }[]).some(
      (c) => c.name === 'harness',
    )
  } catch {
    present = false
  }
  _harnessColumnByDb.set(db as unknown as object, present)
  return present
}

const _traceparentColumnByDb = new WeakMap<object, boolean>()
function statsHasTraceparentColumn(db: SqliteDatabase): boolean {
  const cached = _traceparentColumnByDb.get(db as unknown as object)
  if (cached !== undefined) return cached
  let present: boolean
  try {
    present = (db.prepare('PRAGMA table_info(stats)').all() as { name?: string }[]).some(
      (c) => c.name === 'traceparent',
    )
  } catch {
    present = false
  }
  _traceparentColumnByDb.set(db as unknown as object, present)
  return present
}

/** Same capability probe as {@link statsHasHarnessColumn}, for the `tg_version` provenance stamp. */
const _versionColumnByDb = new WeakMap<object, boolean>()
function statsHasVersionColumn(db: SqliteDatabase): boolean {
  const cached = _versionColumnByDb.get(db as unknown as object)
  if (cached !== undefined) return cached
  let present: boolean
  try {
    present = (db.prepare('PRAGMA table_info(stats)').all() as { name?: string }[]).some(
      (c) => c.name === 'tg_version',
    )
  } catch {
    present = false
  }
  _versionColumnByDb.set(db as unknown as object, present)
  return present
}

/** Same capability probe as {@link statsHasHarnessColumn}, for the `duration_ms` hook-timing column. */
const _durationColumnByDb = new WeakMap<object, boolean>()
export function statsHasDurationColumn(db: SqliteDatabase): boolean {
  const cached = _durationColumnByDb.get(db as unknown as object)
  if (cached !== undefined) return cached
  let present: boolean
  try {
    present = (db.prepare('PRAGMA table_info(stats)').all() as { name?: string }[]).some(
      (c) => c.name === 'duration_ms',
    )
  } catch {
    present = false
  }
  _durationColumnByDb.set(db as unknown as object, present)
  return present
}

export function getGlobalDb(homeDir?: string): SqliteDatabase {
  const basePath = homeDir ? dataDirForHome(homeDir) : dataDir()
  const dbPath = path.join(basePath, 'global.db')
  const db = getDb(dbPath)
  // A read-only fallback connection (db.ts's allowReadOnlyIndex) cannot take DDL; its tables are the ones the last writable open left.
  if (!_globalSchemaApplied.has(dbPath) && !isReadOnlyDb(dbPath)) {
    db.exec(GLOBAL_SCHEMA_SQL)
    migrateGlobalSchema(db)
    _globalSchemaApplied.add(dbPath)
  }
  return db
}

function globalDbPathFor(homeDir?: string): string {
  return path.join(homeDir ? dataDirForHome(homeDir) : dataDir(), 'global.db')
}

function globalDbExists(homeDir?: string): boolean {
  return fs.existsSync(globalDbPathFor(homeDir))
}

const GLOBAL_DB_MISSING_REASON = 'global.db does not exist yet, so no stats have been recorded in this data directory'

/** {@link getGlobalDb} for a report that only reads: when global.db does not exist yet it answers from an empty in-memory database with the same tables instead of creating the file, so `doctor`, `stats` and the other read commands on a fresh data dir report "no data" and leave nothing behind. Writers keep using getGlobalDb. */
export function readGlobalDb(homeDir?: string): SqliteDatabase {
  if (globalDbExists(homeDir)) return getGlobalDb(homeDir)
  const d = new Database(':memory:')
  d.exec(GLOBAL_SCHEMA_SQL)
  return d
}

/** Raw `stats` rows older than this are aggregated into `stats_daily_rollup` and deleted -- `stats` accumulates for the life of the install with no size cap of its own (411,208 rows / ~54 MB with indexes measured on one real install), and every actual consumer of raw rows either only needs day/kind/harness/tg_version totals (summarize(), which folds the rollup back in below) or only ever reads the newest few thousand rows by rowid regardless of calendar age (checkCompactionChannel in cli_doctor.ts, COMPACTION_STATS_SCAN_CEILING). `token-goat stats` defaults to --window-days 30; 180 days is 6x that default window, generous headroom for anyone who types a larger --window-days without keeping the table unbounded. Exported so a guard/test can assert against the same number the rollup actually runs with instead of a restated literal. */
export const STATS_RETENTION_DAYS = 180
/** How long an unrecognized tool-name row is kept before the rollup prunes it. Longer than doctor's near-miss window (7 days in cli_doctor.ts) so a row doctor has already dismissed as resolved residue is not deleted out from under it mid-report. */
export const UNMAPPED_TOOL_RETENTION_DAYS = 30
/** How often the rollup+prune pass (a full aggregate scan) is allowed to run, regardless of how often recordStat() itself fires. */
const STATS_ROLLUP_INTERVAL_MS = 6 * 60 * 60 * 1000

// Buckets by Date, not SQLite's 'localtime' modifier, so a process whose TZ changes after start moves every bucket.
const STATS_LOCAL_DAY_FUNCTION = 'TG_STATS_LOCAL_DAY'
const STATS_LOCAL_DAY_EXPRESSION = `${STATS_LOCAL_DAY_FUNCTION}(ts)`

function registerStatsLocalDay(db: SqliteDatabase): void {
  db.function(STATS_LOCAL_DAY_FUNCTION, {}, (ts: number) => toLocalDateKey(new Date(ts * 1000)))
}

/** Aggregate every `stats` row older than `retentionDays` into `stats_daily_rollup` (summed by day/kind/harness/tg_version) and delete those rows from `stats`, in one transaction. Transactional, not two independent statements: the INSERT...ON CONFLICT accumulates onto whatever a prior rollup already summed for that day, so if the DELETE ran without the matching INSERT already having committed, the next run's aggregation over the still-present rows would double-count them into the rollup. Wrapping both in one transaction means an interruption (crash, SIGTERM) rolls back to before either ran -- the next scheduled pass sees the exact same un-rolled-up rows and redoes the same work, never double-counts, and never loses a row. Bounded by `ts < cutoff` on both statements, so it is safe to run against a database this function has never seen before (no schema-version assumption beyond the two tables this module already owns). Fail-soft, matching every other write path in this module. */
export function rollupAndPruneStats(db: SqliteDatabase, retentionDays: number = STATS_RETENTION_DAYS): void {
  try {
    registerStatsLocalDay(db)
    const cutoffTs = Math.floor(Date.now() / 1000) - retentionDays * 86400
    // One day per transaction: a failure part way leaves each finished day both rolled up and deleted, and the unfinished rest untouched, so a rerun never counts a day twice.
    const rollOneDay = db.transaction((cutoff: number, day: string) => {
      db.prepare(
        `INSERT INTO stats_daily_rollup (day, kind, harness, tg_version, events, bytes_saved, tokens_saved)
         SELECT ${STATS_LOCAL_DAY_EXPRESSION} AS day,
                kind,
                COALESCE(harness, '') AS harness,
                COALESCE(tg_version, '') AS tg_version,
                COUNT(*), SUM(bytes_saved), SUM(tokens_saved)
         FROM stats
         WHERE ts < ? AND ${STATS_LOCAL_DAY_EXPRESSION} = ?
         GROUP BY day, kind, harness, tg_version
         ON CONFLICT(day, kind, harness, tg_version) DO UPDATE SET
           events = events + excluded.events,
           bytes_saved = bytes_saved + excluded.bytes_saved,
           tokens_saved = tokens_saved + excluded.tokens_saved`,
      ).run(cutoff, day)
      db.prepare(`DELETE FROM stats WHERE ts < ? AND ${STATS_LOCAL_DAY_EXPRESSION} = ?`).run(cutoff, day)
    })
    const days = db.prepare(`SELECT DISTINCT ${STATS_LOCAL_DAY_EXPRESSION} AS day FROM stats WHERE ts < ? ORDER BY day`).all(cutoffTs) as Array<{ day: string }>
    for (const { day } of days) rollOneDay(cutoffTs, day)
    const run = db.transaction(() => {
      try {
        const unmappedCutoff = Math.floor(Date.now() / 1000) - UNMAPPED_TOOL_RETENTION_DAYS * 86400
        db.prepare(`DELETE FROM unmapped_tools WHERE last_seen < ?`).run(unmappedCutoff)
      } catch {
        // Table may not exist yet on pre-migration database
      }
      try {
        const keysCutoff = Math.floor(Date.now() / 1000) - UNMAPPED_TOOL_RETENTION_DAYS * 86400
        db.prepare(`DELETE FROM unmapped_input_keys WHERE last_seen < ?`).run(keysCutoff)
      } catch {
        // Its own try so an unmapped_tools failure cannot skip it; the table is created lazily on first drift and may not exist yet.
      }
    })
    run()
  } catch {
    // Fail-soft: never block the stat write that triggers this (see recordStat's call site).
  }
}

/** Delete `hint_emissions` rows older than `retentionDays` so hint_stats.ts's per-emission ledger stops growing without bound the same way `stats` already does. The SQL lives here rather than in hint_stats.ts (which owns that table) because hint_stats.ts already imports {@link summarize}/{@link SOURCE_HINT} from this module -- importing back from hint_stats.ts here would make the two modules circular, and a circular import between them reordered the bundle's module init enough to break `registerHook` at startup (confirmed by a full-suite run). Uses the same generous {@link STATS_RETENTION_DAYS} floor as `stats` because hint_stats.ts's `categoryStats`/`shouldSuppress` aggregate `hint_emissions` all-time with no window of their own -- a shorter cutoff risks flipping a verdict by dropping rows still counted in that all-time total. `hint_suppression_probes` is deliberately not pruned: it is a single upserted row per (category, harness) with no timestamp column, already bounded by that key, not a growing log. */
export function pruneHintEmissions(db: SqliteDatabase, retentionDays: number = STATS_RETENTION_DAYS): void {
  try {
    const cutoffMs = Date.now() - retentionDays * 86400 * 1000
    db.prepare(`DELETE FROM hint_emissions WHERE emitted_at < ?`).run(cutoffMs)
  } catch {
    // Fail-soft: never block the stat write that triggers this (see recordStat's call site).
  }
}

/** Delete `semantic_queries` rows older than `retentionDays`, on the same retention as `stats` so the two ledgers age out together. */
export function pruneSemanticQueries(db: SqliteDatabase, retentionDays: number = STATS_RETENTION_DAYS): void {
  try {
    db.prepare(`DELETE FROM semantic_queries WHERE ts < ?`).run(Math.floor(Date.now() / 1000) - retentionDays * 86400)
  } catch {
    // Fail-soft: never block the stat write that triggers this (see recordStat's call site).
  }
}

/** Newest `skill_version_snapshots` rows kept by {@link pruneSkillVersionSnapshots}, counted by insertion order. */
const SKILL_SNAPSHOT_KEEP_NEWEST = 2000

/** Most `skill_version_snapshots` rows one pass removes beyond the age rule. */
const SKILL_SNAPSHOT_PRUNE_BATCH = 1000

/** Bound `skill_version_snapshots`, which gets one row per session and has no time column. A row whose nudge was sent (`notified_at`, seconds) and is older than `retentionDays` is removed: its session has nothing left to be told. A row never notified carries no time, so only its place counts: rows beyond the newest {@link SKILL_SNAPSHOT_KEEP_NEWEST} by insertion order go, oldest first, up to {@link SKILL_SNAPSHOT_PRUNE_BATCH} a pass. A reload updates a row in place and keeps its place, so a session older than that many newer ones loses its drift nudge, which is cheap. Runs only from the worker's maintenance pass, never from a hook. */
export function pruneSkillVersionSnapshots(db: SqliteDatabase, retentionDays: number = STATS_RETENTION_DAYS): void {
  try {
    db.prepare(`DELETE FROM skill_version_snapshots WHERE notified_at IS NOT NULL AND notified_at < ?`).run(Math.floor(Date.now() / 1000) - retentionDays * 86400)
    const edge = db.prepare(`SELECT rowid AS r FROM skill_version_snapshots ORDER BY rowid DESC LIMIT 1 OFFSET ?`).get(SKILL_SNAPSHOT_KEEP_NEWEST - 1) as { r?: number } | undefined
    if (edge?.r === undefined) return
    db.prepare(`DELETE FROM skill_version_snapshots WHERE rowid IN (SELECT rowid FROM skill_version_snapshots WHERE rowid < ? ORDER BY rowid LIMIT ?)`).run(edge.r, SKILL_SNAPSHOT_PRUNE_BATCH)
  } catch {
    // Fail-soft: a database without the table (pre-migration) skips the pass; the next one tries again.
  }
}

/** `hook:*` rows (relay.ts's per-invocation duration_ms) fire on every hook call the running install makes -- an order of magnitude more often than any other kind in this table -- and {@link rollupAndPruneStats}'s day/kind/harness/tg_version rollup keeps only a summed count for whatever it aggregates, throwing away the individual durations hook_latency.ts's hookLatencyBreakdown() needs for a median/p95. A percentile over month-old latencies answers a question nobody asks ("was token-goat slow last quarter"), so raw rows are deleted outright at a much shorter window than {@link STATS_RETENTION_DAYS} rather than carried into the rollup at all. */
export const HOOK_STATS_RETENTION_DAYS = 7

/** How many days of hook calls a report over `windowDays` (0 = all time) can hold: the window, or the kept days when the window is longer. */
export function hookCallsDaysCounted(windowDays: number): number {
  return windowDays > 0 ? Math.min(windowDays, HOOK_STATS_RETENTION_DAYS) : HOOK_STATS_RETENTION_DAYS
}

/** True when a report over `windowDays` (0 = all time) is longer than the days hook calls are kept, so its hook-call number covers fewer days than the heading says. */
export function hookCallsCoverFewerDays(windowDays: number): boolean {
  return windowDays <= 0 || windowDays > HOOK_STATS_RETENTION_DAYS
}

/** Set to `1` on a hook call a diagnostic makes itself (doctor's Copilot CLI check runs the wired preToolUse command to prove it still launches), so that call leaves no `hook:*` row. Those rows are what doctor reports as the harness's own hook calls, in its latency check and its native hook client counts, and a probe counted among them reports doctor's own call as one the harness made. */
export const HOOK_PROBE_ENV = 'TOKEN_GOAT_HOOK_PROBE'

// Rows per DELETE batch; each batch autocommits, so the write lock is released between batches.
const HOOK_STATS_PRUNE_BATCH_ROWS = 5000
// limit: 20 batches of 5000 rows per pass revisit-when: hook backlog outlasts one maintenance pass
const HOOK_STATS_PRUNE_MAX_BATCHES = 20

/** Delete `hook:*` rows older than `retentionDays` -- see {@link HOOK_STATS_RETENTION_DAYS}'s doc comment for why this runs ahead of the general rollup instead of feeding it. */
export function pruneHookStats(db: SqliteDatabase, retentionDays: number = HOOK_STATS_RETENTION_DAYS): void {
  try {
    const cutoffTs = Math.floor(Date.now() / 1000) - retentionDays * 86400
    const deleteBatch = db.prepare(`DELETE FROM stats WHERE id IN (SELECT id FROM stats WHERE kind LIKE 'hook:%' AND ts < ? LIMIT ?)`)
    for (let batch = 0; batch < HOOK_STATS_PRUNE_MAX_BATCHES; batch++) {
      const { changes } = deleteBatch.run(cutoffTs, HOOK_STATS_PRUNE_BATCH_ROWS)
      if (Number(changes) < HOOK_STATS_PRUNE_BATCH_ROWS) break
    }
  } catch {
    // Fail-soft: a failed batch leaves the rest for the next maintenance pass.
  }
}

/** Run {@link rollupAndPruneStats}, {@link pruneHintEmissions} and {@link pruneHookStats} if it hasn't run in the last {@link STATS_ROLLUP_INTERVAL_MS}, recorded via the single-row `stats_maintenance` throttle shared by all three. Called from the worker loop, never from a stat write, so a hook call does not pay for a delete pass. Fail-soft: any error here (including on a pre-migration database missing the throttle table) is swallowed, and the throttle row is already written, so the next attempt waits a full interval. */
export function maybeRunStatsMaintenance(db: SqliteDatabase): void {
  try {
    const now = Date.now()
    const row = db.prepare(`SELECT last_rollup_ts FROM stats_maintenance WHERE id = 1`).get() as
      | { last_rollup_ts?: number }
      | undefined
    const last = row?.last_rollup_ts ?? 0
    if (now - last < STATS_ROLLUP_INTERVAL_MS) return
    const passes = (): void => {
      db.prepare(
        `INSERT INTO stats_maintenance (id, last_rollup_ts) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET last_rollup_ts = excluded.last_rollup_ts`,
      ).run(now)
      pruneHookStats(db)
      rollupAndPruneStats(db)
      pruneHintEmissions(db)
      pruneSemanticQueries(db)
      pruneSkillVersionSnapshots(db)
      pruneTestIsolationLeakRows(db)
      dropRetiredPythonTables(db)
    }
    // The whole pass is one marked write: most of it is autocommit batches (pruneHookStats deletes 5000 rows at a time) that no transaction would mark. A database other than the machine-wide global.db is never marked.
    const markDir = writeMarkDirFor(db.name)
    if (markDir === null) passes()
    else withDbWriteMark(markDir, 'maintenance', passes)
  } catch {
    // Fail-soft: see doc comment above.
  }
}

// Distinguishes "genuinely no stats ever recorded" from "stats exist but every one falls outside the requested --window-days" -- same empty-vs-filtered-store distinction already made for dead/types (--exclude-tests, --grep) so a caller sees a bare "no stats" as a filter artifact rather than a broken telemetry pipeline. Only queried once summarize() already found zero rows in-window, so the common (non-empty) path pays nothing extra.
/** The line a stats report prints when no event falls in its window: "No stats recorded yet." when none was ever recorded, else how many were recorded outside the last `windowDays` days. */
export function noStatsMessage(windowDays: number, homeDir?: string): string {
  const failures = readStatsWriteFailures(homeDir)
  const withFailures = (message: string): string => (failures === null ? message : `${message}\n${statsWriteFailuresLine(failures)}`)
  // A data directory with no global.db is not the same answer as an empty ledger: nothing could have been read, so the report says so and names the file.
  if (!globalDbExists(homeDir)) return withFailures(displaySafeText(`No stats database at ${globalDbPathFor(homeDir)} (unknown: ${GLOBAL_DB_MISSING_REASON}).`))
  if (windowDays <= 0) return withFailures('No stats recorded yet.')
  const db = readGlobalDb(homeDir)
  let total = (db.prepare('SELECT COUNT(*) as c FROM stats').get() as { c: number }).c
  // Events rollupAndPruneStats already aggregated-and-deleted still happened -- omitting them here would silently shrink this count every time the rollup runs, which is exactly the kind of drift a self-measurement surface must not show.
  try {
    const rollupTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stats_daily_rollup'`)
      .get()
    if (rollupTable !== undefined) {
      const rolledUp = (db.prepare('SELECT COALESCE(SUM(events), 0) as c FROM stats_daily_rollup').get() as { c: number }).c
      total += rolledUp
    }
  } catch (err) {
    // A rollup table that exists and cannot be read hides how many events were recorded, so neither "none" nor a raw-only count is true.
    return withFailures(`Stats are unknown: stats_daily_rollup could not be read (${hideErrorText(extractErrorMessage(err))}), so days already rolled up are not counted.`)
  }
  if (total === 0) return withFailures('No stats recorded yet.')
  return withFailures(`No stats in the last ${countNoun(windowDays, 'day')} (${total} recorded outside this window; use --window-days 0 for all time).`)
}

/** Minimum time between {@link recordStatWriteFailure} log lines, so a genuinely down global.db -- every recordStat call on every hook of every tool call failing -- produces one line per window instead of one per call. One marker for the whole data dir rather than per-kind or per-project (contrast index_prune.ts's recordKnownRootThrottled, which is deliberately per-directory): the database itself is what failed, and every recordStat call anywhere shares that one fate, so there is nothing to key the window on but the failure itself. */
const STATS_WRITE_FAILURE_LOG_MIN_INTERVAL_MS = 60 * 1000

function statsWriteFailureMarkerPath(dir: string): string {
  return path.join(dir, 'stats-write-failed.marker')
}

function statsWriteFailureLogPath(dir: string): string {
  return path.join(dir, 'stats-write-failed.log')
}

/** Reads stats-write-failed.log back: null when there is none (no write has failed), else the logged count and the latest line's time and reason. An unreadable log is reported as such rather than as no failures. */
export function readStatsWriteFailures(homeDir?: string): StatsWriteFailures | null {
  const logPath = statsWriteFailureLogPath(homeDir ? dataDirForHome(homeDir) : dataDir())
  let raw: string
  let tailOnly: boolean
  let fd: number | null = null
  try {
    fd = fs.openSync(logPath, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - RESIDENT_TAIL_MAX_BYTES)
    tailOnly = start > 0
    const buf = Buffer.allocUnsafe(size - start)
    const read = fs.readSync(fd, buf, 0, buf.length, start)
    raw = buf.subarray(0, read).toString('utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { count: null, count_is_lower_bound: false, latest_at: null, latest_reason: `stats-write-failed.log exists but could not be read: ${extractErrorMessage(err)}` }
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
  const allLines = raw.split('\n').filter((l) => l.length > 0)
  // A window that starts mid-file starts mid-line; the leading fragment is neither a whole record nor countable.
  if (tailOnly) allLines.shift()
  // The marker a rewrite leaves is not a failure: it is the proof lines were dropped, so it turns the count into a floor and stays out of it.
  const lines = allLines.filter((l) => !STATS_LOG_TRIMMED_LINE.test(l))
  const trimmed = tailOnly || lines.length !== allLines.length
  const last = lines[lines.length - 1]
  if (last === undefined) return trimmed ? { count: null, count_is_lower_bound: false, latest_at: null, latest_reason: 'stats-write-failed.log was cut down to fit its size bound and holds no complete failure line' } : null
  const parsed = /^(\S+) recordStat write failed for kind=\S+: (.*)$/.exec(last)
  return { count: lines.length, count_is_lower_bound: trimmed, latest_at: parsed?.[1] ?? null, latest_reason: parsed?.[2] ?? last }
}

/** The kind of the first line a rewrite of stats-write-failed.log leaves, shaped like a record so every reader of the file that splits it into dated lines still parses it. */
const STATS_LOG_TRIMMED_KIND = 'stats_log_trimmed'

const STATS_LOG_TRIMMED_LINE = new RegExp(`^\\S+ recordStat write failed for kind=${STATS_LOG_TRIMMED_KIND}: `)

/** The one line every stats surface prints when {@link readStatsWriteFailures} found a log, so a gap in the numbers is explained where it is seen. */
export function statsWriteFailuresLine(failures: StatsWriteFailures): string {
  const head =
    failures.count === null
      ? 'Stats writes failed (count unknown)'
      : `Stats writes failed: ${failures.count_is_lower_bound ? 'at least ' : ''}${failures.count} logged${failures.count_is_lower_bound ? ' (newest part of the log only)' : ''}`
  const when = failures.latest_at === null ? '' : `, latest ${failures.latest_at}`
  return displaySafeText(`${head}${when}: ${failures.latest_reason}`)
}

/** Out-of-band record of a {@link recordStat} write that never reached `global.db`, mirroring worker.ts's `worker-errors.log` pattern (a plain appended file, one line per event) rather than inventing a new mechanism -- but into its own file, not that one, since worker-errors.log is the worker daemon's own log and this failure can happen from any process that calls recordStat. Writing the failure back into `global.db` itself would be circular: that database is what just refused the write. Records the kind, the error, the writing pid, its SQLite code and a holder field (SQLite does not expose the lock holder, so it is recorded as unknown), not the lost bytes/tokens/detail payload -- the diagnostic value here is "the stats database is refusing writes", not a reconstruction of the row that was lost. Throttled by {@link STATS_WRITE_FAILURE_LOG_MIN_INTERVAL_MS} so an actual outage does not turn this file into its own unbounded-growth incident. Best-effort: never throws, matching recordStat's own contract that it must never block or slow the hook path. */
function recordStatWriteFailure(kind: string, err: unknown, dir: string = dataDir()): void {
  try {
    const markerPath = statsWriteFailureMarkerPath(dir)
    try {
      if (Date.now() - fs.statSync(markerPath).mtimeMs < STATS_WRITE_FAILURE_LOG_MIN_INTERVAL_MS) return
    } catch {
      // No marker yet, or unreadable: treat as outside the window.
    }
    ensureDirSync(dir)
    fs.writeFileSync(markerPath, '')
    const code = typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'unknown'
    const line = `${new Date().toISOString()} recordStat write failed for kind=${kind}: ${extractErrorMessage(err)} [pid=${process.pid} code=${code} holder=unknown]`
    const logPath = statsWriteFailureLogPath(dir)
    const entry = displaySafeText(line.replace(/[\n\r]+$/, '')) + '\n'
    const entryBytes = Buffer.byteLength(entry)
    let size = 0
    try {
      size = fs.statSync(logPath).size
    } catch {
      // No log yet: a plain append creates it.
    }
    if (size + entryBytes <= RESIDENT_TAIL_MAX_BYTES) {
      fs.appendFileSync(logPath, entry)
      return
    }
    // Past the window readStatsWriteFailures reads: rewrite the log to a dropped-lines marker, its newest whole lines and this entry, so it never grows without bound, the newest record survives, and the reader still knows its count is a floor.
    const marker = `${new Date().toISOString()} recordStat write failed for kind=${STATS_LOG_TRIMMED_KIND}: earlier lines were dropped to keep this log under ${RESIDENT_TAIL_MAX_BYTES} bytes\n`
    // Keeps the newest half, and drops a marker an earlier rewrite left, so the file never carries two.
    keepNewestHalf(logPath, RESIDENT_TAIL_MAX_BYTES, marker, entry, (l) => STATS_LOG_TRIMMED_LINE.test(l))
  } catch {
    // Best-effort out-of-band sink -- if even this fails, there is nowhere else for it to go.
  }
}
export { recordStatWriteFailure }

const STATS_WRITE_BUSY_TIMEOUT_MS = SHORT_WRITE_BUSY_TIMEOUT_MS

/** Ensures the stats schema and writes through a separately cached short-wait connection. During a hook's busy pause the write is refused at once; the stat batch flush passes `honorPause: false`, since it keeps its rows and spaces its own retries. */
export function withTelemetryWriteDb(write: (db: SqliteDatabase) => void, options: { honorPause: boolean } = { honorPause: true }): void {
  if (options.honorPause && telemetryWritesPaused()) throw telemetryPausedError()
  try {
    getGlobalDb()
  } catch (error) {
    pauseTelemetryAfterBusy(error)
    throw error
  }
  const dbPath = path.join(dataDir(), 'global.db')
  // Served read-only: the row has nowhere to go and stats are already off.
  if (isReadOnlyDb(dbPath)) return
  const db = getTelemetryDb(dbPath, STATS_WRITE_BUSY_TIMEOUT_MS)
  try {
    write(db)
  } catch (error) {
    closeTelemetryDb(dbPath)
    pauseTelemetryAfterBusy(error)
    throw error
  }
}

/** Probe for the `tool` and `queue_ms` columns; both must exist, see {@link statsHasDurationColumn}. */
const _attributionColumnsByDb = new WeakMap<object, boolean>()
export function statsHasAttributionColumns(db: SqliteDatabase): boolean {
  const cached = _attributionColumnsByDb.get(db as unknown as object)
  if (cached !== undefined) return cached
  let present: boolean
  try {
    const names = (db.prepare('PRAGMA table_info(stats)').all() as { name?: string }[]).map((c) => c.name)
    present = names.includes('tool') && names.includes('queue_ms')
  } catch {
    present = false
  }
  _attributionColumnsByDb.set(db as unknown as object, present)
  return present
}

// One refused burst samples holders once per kind a second: each sample rescans the write marks.
const LOCK_HOLDER_SAMPLE_MIN_INTERVAL_MS = 1000
// limit: per-process map. revisit-when: a report needs every refused write's holders.
const lastLockHolderSampleAt = new Map<string, number>()
// Not perRequest: a reset starts a fresh sample window.
registerReset(() => lastLockHolderSampleAt.clear())

/** One stats row with every value it needs already resolved, so it can be written later. */
interface StatRow {
  ts: number
  kind: string
  bytesSaved: number
  tokensSaved: number
  detail: string | null
  traceparent: string | null
  harness: string
  durationMs: number | undefined
  tool: string | undefined
  queueMs: number | undefined
}

// Bounds the queue at STAT_BATCH_MAX_PENDING; persistent lock contention can retain rows beyond the age cap until a retry succeeds or a final flush drops them.
export const STAT_BATCH_FLUSH_ROWS = 64
export const STAT_BATCH_QUIET_MS = 1000
const STAT_BATCH_MAX_AGE_MS = 5000
const STAT_BATCH_MAX_PENDING = 512
const STAT_BATCH_RETRY_BASE_MS = 1000
const STAT_BATCH_RETRY_MAX_MS = 30_000
const RETRY_TIMER_FLUSH = Symbol('retry timer flush')

type FlushStatBatchOptions = { final?: boolean; [RETRY_TIMER_FLUSH]?: true }

interface StatBatch {
  rows: StatRow[]
  quiet?: NodeJS.Timeout | undefined
  maxAge?: NodeJS.Timeout | undefined
  retryTimer?: NodeJS.Timeout | undefined
  consecutiveBusyFailures: number
  flushing: boolean
}

let statBatch: StatBatch | undefined
let droppedStatRows = 0

/** Inserts one resolved row, with only the columns this database has. */
function writeStatRow(db: SqliteDatabase, row: StatRow): void {
  // Built from whichever optional columns this database actually has rather than one branch per combination: with harness, traceparent, tg_version and duration_ms all optional that would be sixteen arms, and the arm for any un-exercised combination is exactly where a silently-dropped column hides. Column names here are literals, never caller input.
  const cols = ['ts', 'kind', 'bytes_saved', 'tokens_saved', 'detail']
  const vals: unknown[] = [row.ts, row.kind, row.bytesSaved, row.tokensSaved, row.detail]
  if (statsHasHarnessColumn(db)) {
    cols.push('harness')
    vals.push(row.harness)
  }
  if (statsHasTraceparentColumn(db)) {
    cols.push('traceparent')
    vals.push(row.traceparent)
  }
  if (statsHasVersionColumn(db)) {
    cols.push('tg_version')
    vals.push(VERSION)
  }
  if (row.durationMs !== undefined && statsHasDurationColumn(db)) {
    cols.push('duration_ms')
    vals.push(Math.round(row.durationMs))
  }
  if (statsHasAttributionColumns(db)) {
    if (row.tool !== undefined) {
      cols.push('tool')
      vals.push(row.tool)
    }
    if (row.queueMs !== undefined) {
      cols.push('queue_ms')
      vals.push(Math.round(row.queueMs))
    }
  }
  db.prepare(`INSERT INTO stats (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals)
}

/** A failed stats write is recorded, and a lock refusal samples its holders at most once per kind a second. */
function noteStatWriteFailure(kind: string, e: unknown): void {
  recordStatWriteFailure(kind, e)
  if (isLockContention(e)) {
    const last = lastLockHolderSampleAt.get(kind)
    const now = Date.now()
    if (last === undefined || now - last < 0 || now - last >= LOCK_HOLDER_SAMPLE_MIN_INTERVAL_MS) {
      lastLockHolderSampleAt.set(kind, now)
      recordLockHolders(dataDir(), kind)
    }
  }
}

/** Starts holding this process's stats rows until {@link flushStatBatch}, so a resident server answers the next call without first writing this one. */
export function beginStatBatch(): void {
  statBatch ??= { rows: [], consecutiveBusyFailures: 0, flushing: false }
}

/** Writes the held rows and stops holding: the close of {@link beginStatBatch}. */
export function endStatBatch(): void {
  flushStatBatch()
  statBatch = undefined
}

/** Writes held rows in one transaction; final flushes drop failures, while busy retries retain them. */
export function flushStatBatch(options: FlushStatBatchOptions = {}): void {
  const final = options.final ?? true
  const batch = statBatch
  if (batch === undefined || batch.flushing) return
  if (!final && batch.retryTimer !== undefined) {
    if (options[RETRY_TIMER_FLUSH] !== true) return
    batch.retryTimer = undefined
  }
  if (batch.quiet !== undefined) clearTimeout(batch.quiet)
  if (batch.maxAge !== undefined) clearTimeout(batch.maxAge)
  batch.quiet = undefined
  batch.maxAge = undefined
  if (final) {
    if (batch.retryTimer !== undefined) clearTimeout(batch.retryTimer)
    batch.retryTimer = undefined
    batch.consecutiveBusyFailures = 0
  }
  if (batch.rows.length === 0) return
  const rows = batch.rows.splice(0, batch.rows.length)
  batch.flushing = true
  let succeeded = false
  let writeError: unknown
  try {
    // On the hook budget: a flush can run between requests, and must not hold the server for the patient wait.
    withHookDbWaits(() =>
      withTelemetryWriteDb((db) => {
        // `.immediate()` takes the write lock at BEGIN, as index_reclaim.ts's reclaimIndex explains, so a flush that cannot get it fails at once and not after a read snapshot has gone stale.
        db.transaction(() => {
          for (const row of rows) writeStatRow(db, row)
        }).immediate()
      }, { honorPause: false }),
    )
    succeeded = true
  } catch (e) {
    writeError = e
  } finally {
    batch.flushing = false
  }
  if (succeeded) {
    if (batch.retryTimer !== undefined) clearTimeout(batch.retryTimer)
    batch.retryTimer = undefined
    batch.consecutiveBusyFailures = 0
    if (batch.rows.length >= STAT_BATCH_FLUSH_ROWS) {
      flushStatBatch({ final: false })
    } else if (batch.rows.length > 0) {
      batch.quiet = setTimeout(flushStatBatch.bind(undefined, { final: false }), STAT_BATCH_QUIET_MS)
      batch.quiet.unref()
      if (batch.maxAge === undefined) {
        batch.maxAge = setTimeout(flushStatBatch.bind(undefined, { final: false }), STAT_BATCH_MAX_AGE_MS)
        batch.maxAge.unref()
      }
    }
    return
  }
  if (!final && isLockContention(writeError)) {
    batch.rows = rows.concat(batch.rows)
    const excess = batch.rows.length - STAT_BATCH_MAX_PENDING
    if (excess > 0) {
      const dropped = batch.rows.splice(0, excess)
      droppedStatRows += dropped.length
      noteStatWriteFailure(
        dropped[0]?.kind ?? 'stats',
        new Error(`stat batch queue cap overflow dropped ${dropped.length} oldest rows`),
      )
    }
    batch.consecutiveBusyFailures++
    const delay = Math.min(
      STAT_BATCH_RETRY_MAX_MS,
      STAT_BATCH_RETRY_BASE_MS * 2 ** (batch.consecutiveBusyFailures - 1),
    )
    batch.retryTimer = setTimeout(
      flushStatBatch.bind(undefined, { final: false, [RETRY_TIMER_FLUSH]: true }),
      delay,
    )
    batch.retryTimer.unref()
    const kind = rows[0]?.kind ?? 'stats'
    const last = lastLockHolderSampleAt.get(kind)
    const now = Date.now()
    if (last === undefined || now - last < 0 || now - last >= LOCK_HOLDER_SAMPLE_MIN_INTERVAL_MS) {
      lastLockHolderSampleAt.set(kind, now)
      recordLockHolders(dataDir(), kind)
    }
    return
  }
  const dropped = final ? rows.concat(batch.rows.splice(0)) : rows
  droppedStatRows += dropped.length
  if (batch.retryTimer !== undefined) clearTimeout(batch.retryTimer)
  batch.retryTimer = undefined
  batch.consecutiveBusyFailures = 0
  if (final) {
    if (batch.quiet !== undefined) clearTimeout(batch.quiet)
    if (batch.maxAge !== undefined) clearTimeout(batch.maxAge)
    batch.quiet = undefined
    batch.maxAge = undefined
  }
  noteStatWriteFailure(dropped[0]?.kind ?? 'stats', writeError)
}

/** Rows this process dropped because a flush of its held batch failed. */
export function statBatchDroppedRows(): number {
  return droppedStatRows
}

function queueStatRow(batch: StatBatch, row: StatRow): void {
  batch.rows.push(row)
  const excess = batch.rows.length - STAT_BATCH_MAX_PENDING
  if (excess > 0) {
    const dropped = batch.rows.splice(0, excess)
    droppedStatRows += dropped.length
    noteStatWriteFailure(
      dropped[0]?.kind ?? 'stats',
      new Error(`stat batch queue cap overflow dropped ${dropped.length} oldest rows`),
    )
  }
  if (batch.retryTimer !== undefined || batch.flushing) return
  if (batch.rows.length >= STAT_BATCH_FLUSH_ROWS) {
    flushStatBatch({ final: false })
    return
  }
  if (batch.quiet !== undefined) clearTimeout(batch.quiet)
  batch.quiet = setTimeout(flushStatBatch.bind(undefined, { final: false }), STAT_BATCH_QUIET_MS)
  batch.quiet.unref()
  if (batch.maxAge === undefined) {
    batch.maxAge = setTimeout(flushStatBatch.bind(undefined, { final: false }), STAT_BATCH_MAX_AGE_MS)
    batch.maxAge.unref()
  }
}

/** Record a stat event in the global database. Silently no-ops on any error so hook paths are never blocked. Pass `_testDb` in tests to inject a pre-initialized database. */
export function recordStat(
  kind: string,
  bytesSaved = 0,
  tokensSaved = 0,
  _testDb?: SqliteDatabase,
  detail?: string,
  traceparent?: string,
  durationMs?: number,
  tool?: string,
  queueMs?: number,
): void {
  // A diagnostic's own hook call (doctor's preToolUse check, the headless probe) is not one the harness made: it leaves no row, and on a machine nothing was indexed on it must not create the ledger either.
  if (_testDb === undefined && process.env[HOOK_PROBE_ENV] === '1') return
  try {
    // Resolved here, at the call, so a row held in a batch keeps the values it had when it was recorded.
    const row: StatRow = {
      ts: Math.floor(Date.now() / 1000),
      kind,
      bytesSaved,
      tokensSaved,
      // Redacted before storage, so a token passed as a flag never reaches the stats table.
      detail: typeof detail === 'string' ? redactSecrets(detail).text : null,
      traceparent: traceparent ?? process.env['TRACEPARENT'] ?? process.env['traceparent'] ?? null,
      harness: getHarnessName(),
      durationMs,
      tool,
      queueMs,
    }
    if (_testDb === undefined && statBatch !== undefined) {
      queueStatRow(statBatch, row)
      return
    }
    if (_testDb) writeStatRow(_testDb, row)
    else withTelemetryWriteDb((db) => writeStatRow(db, row))
  } catch (e) {
    // Best-effort — never block the hook path. The write is still lost, but recordStatWriteFailure gives it somewhere to land that does not share fate with the database that just refused it.
    noteStatWriteFailure(kind, e)
  }
}

/** One row of the unrecognized-tool histogram, newest activity first. */
export interface UnmappedToolRow {
  harness: string
  tool_name: string
  event_name: string
  /** A tool token-goat *does* handle for this event whose name differs only by case or separators, or `null`. */
  near_miss: string | null
  hits: number
  last_seen: number
}

/** Longest tool name stored. The name comes from the harness, so it is bounded here rather than trusted. */
const MAX_TOOL_NAME_CHARS = 200

/** Note that a tool name reached a hook event for which token-goat registers named handlers, and matched none of them. This is the one detector in the codebase that does not encode a belief about a harness. Every other check -- the bridge capability matrix, the hook/harness fixture matrix, even the derived Copilot shape manifest -- describes what this repo thinks a harness sends. This records what actually arrived. That matters most for the nine bridges nobody can dogfood: the histogram is the only ground truth about their real tool vocabulary. Keyed rather than appended, so the table is bounded by the number of *distinct* names ever seen (tens of rows) instead of growing one row per tool call. */
export function recordUnmappedTool(
  toolName: string,
  eventName: string,
  nearMiss: string | null,
  _testDb?: SqliteDatabase,
): void {
  try {
    if (!toolName) return
    const db = _testDb ?? getGlobalDb()
    const now = Math.floor(Date.now() / 1000)
    db.prepare(
      `INSERT INTO unmapped_tools (harness, tool_name, event_name, near_miss, first_seen, last_seen, hits)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(harness, tool_name, event_name) DO UPDATE SET
         hits = hits + 1,
         last_seen = excluded.last_seen,
         near_miss = excluded.near_miss`,
    ).run(getHarnessName(), toolName.slice(0, MAX_TOOL_NAME_CHARS), eventName, nearMiss, now, now)
  } catch {
    // Best-effort — an observation must never block or fail the hook path it observes.
  }
}

/** Read the unrecognized-tool histogram back, busiest first. Returns `[]` when the table is absent. */
export function readUnmappedTools(dbPath?: string, homeDir?: string): UnmappedToolRow[] {
  try {
    const db = dbPath ? getDb(dbPath) : readGlobalDb(homeDir)
    return db
      .prepare(
        'SELECT harness, tool_name, event_name, near_miss, hits, last_seen FROM unmapped_tools ORDER BY hits DESC, tool_name ASC',
      )
      .all() as UnmappedToolRow[]
  } catch {
    // No table yet (a database from before this release, read without going through getGlobalDb).
    return []
  }
}

/** True for a tool name a handler pattern (e.g. `^mcp__`) covers: such a name was never unmapped. */
export function patternCoverage(patterns: readonly string[]): (toolName: string) => boolean {
  const regexes = patterns.map((p) => new RegExp(p))
  return (toolName) => regexes.some((re) => re.test(toolName))
}

/** Deletes unmapped_tools rows a handler pattern covers (older builds). Run by `doctor --repair` only. */
export function pruneStalePatternCoveredUnmappedTools(db: SqliteDatabase, patterns: readonly string[]): void {
  if (patterns.length === 0) return
  const covered = patternCoverage(patterns)
  try {
    const rows = db.prepare('SELECT DISTINCT tool_name FROM unmapped_tools').all() as { tool_name: string }[]
    const stale = rows.filter((r) => covered(r.tool_name))
    if (stale.length === 0) return
    const del = db.prepare('DELETE FROM unmapped_tools WHERE tool_name = ?')
    for (const r of stale) del.run(r.tool_name)
  } catch {
    // No table yet, or an unreadable one -- nothing to clean up.
  }
}

/** The `stats_flags` row that records the one-time savings receipt as shown. */
export const FIRST_RECEIPT_FLAG = 'first_receipt_shown'

/** Every token this install has recorded as saved, raw rows and rolled-up days together, with count-only kinds left out: the same figure {@link summarize}`(0)` reports as `total_tokens_saved`, from two SUMs instead of loading every row. */
function allTimeTokensSaved(db: SqliteDatabase): number {
  // One read transaction: a rollup committing between the two SUMs would count its days twice.
  return db.transaction((): number => {
    const kinds = [...COUNT_ONLY_KINDS]
    const notCount = kinds.length > 0 ? `WHERE kind NOT IN (${kinds.map(() => '?').join(', ')})` : ''
    const raw = (db.prepare(`SELECT COALESCE(SUM(tokens_saved), 0) AS t FROM stats ${notCount}`).get(...kinds) as { t: number }).t
    // A read-only global.db from before the rollup table has no such table: its days count as zero.
    const rollupTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stats_daily_rollup'`)
      .get()
    if (rollupTable === undefined) return raw
    const rolled = (db.prepare(`SELECT COALESCE(SUM(tokens_saved), 0) AS t FROM stats_daily_rollup ${notCount}`).get(...kinds) as { t: number }).t
    return raw + rolled
  })()
}

/** Claim the one-time savings receipt: returns the all-time tokens saved the first time it is called after anything was saved, and null every other time, including every call once the flag is set. The flag goes in with INSERT OR IGNORE and counts as claimed only when that insert changed a row, so two sessions starting together cannot both show it. Null on any failure: a receipt is a courtesy and never worth an error. */
export function claimFirstSavingsReceipt(testDb?: SqliteDatabase, homeDir?: string, now: number = Date.now()): number | null {
  try {
    const db = testDb ?? getGlobalDb(homeDir)
    if (db.prepare('SELECT 1 FROM stats_flags WHERE name = ?').get(FIRST_RECEIPT_FLAG) !== undefined) return null
    const total = allTimeTokensSaved(db)
    if (total <= 0) return null
    const claimed = db.prepare('INSERT OR IGNORE INTO stats_flags (name, set_ts) VALUES (?, ?)').run(FIRST_RECEIPT_FLAG, Math.floor(now / 1000))
    return claimed.changes === 1 ? total : null
  } catch {
    return null
  }
}

/** When the savings receipt was shown, in epoch milliseconds, or null when it has not been (or the flag cannot be read). */
export function firstReceiptShownAt(testDb?: SqliteDatabase, homeDir?: string): number | null {
  try {
    const db = testDb ?? readGlobalDb(homeDir)
    const row = db.prepare('SELECT set_ts FROM stats_flags WHERE name = ?').get(FIRST_RECEIPT_FLAG) as { set_ts: number } | undefined
    return row === undefined ? null : row.set_ts * 1000
  } catch {
    return null
  }
}

/** Ignored hint rows emitted since `sinceTs` (epoch seconds; null counts all time), or undefined when hint_emissions or its columns are not readable on this connection. */
function countIgnoredHints(db: SqliteDatabase, sinceTs: number | null): number | undefined {
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM hint_emissions WHERE displayed = 1 AND observable = 1 AND resolved = 1 AND acted_on = 0${sinceTs !== null ? ' AND emitted_at >= ?' : ''}`)
      .get(...(sinceTs !== null ? [sinceTs * 1000] : [])) as { n: number } | undefined
    return row === undefined ? undefined : Number(row.n)
  } catch {
    return undefined
  }
}

export function summarize(windowDays: number = 30, testDb?: SqliteDatabase, homeDir?: string): StatsSummary {
  const t0 = Date.now()
  const sinceTs =
    windowDays > 0 ? Math.floor((Date.now() - windowDays * 24 * 60 * 60 * 1000) / 1000) : null

  const byKind: Record<string, StatsBucket> = {}
  const byDay: Record<string, StatsBucket> = {}
  const byHarness: Record<string, StatsBucket> = {}
  const byPricingVersion: Record<string, StatsBucket> = {}
  let totalEvents = 0
  let totalBytes = 0
  let totalTokens = 0

  const dbMissing = testDb === undefined && !globalDbExists(homeDir)
  let totalsUnknownReason: string | null = dbMissing ? GLOBAL_DB_MISSING_REASON : null
  const db = testDb ?? readGlobalDb(homeDir)
  registerStatsLocalDay(db)
  // Selected only when the column is actually there: an injected `testDb` may carry a table this module never migrated, and naming a missing column would throw out of summarize() entirely rather than degrading to "harness not recorded".
  const hasHarness = statsHasHarnessColumn(db)
  const hasVersion = statsHasVersionColumn(db)
  // Aggregate in SQLite so JavaScript receives only distinct reporting buckets instead of materializing every event. Local-day grouping matches rollups; ordering by MAX(ts) preserves newest-first map insertion order.
  const dayExpr = STATS_LOCAL_DAY_EXPRESSION
  const harnessExpr = hasHarness ? "COALESCE(harness, '')" : "''"
  const versionExpr = hasVersion ? "COALESCE(tg_version, '')" : "''"
  const query = `
    SELECT ${dayExpr} AS day, kind, ${harnessExpr} AS harness, ${versionExpr} AS tg_version,
           COUNT(*) AS events, COALESCE(SUM(bytes_saved), 0) AS bytes_saved,
           COALESCE(SUM(tokens_saved), 0) AS tokens_saved
    FROM stats
    ${sinceTs !== null ? 'WHERE ts >= ?' : ''}
    GROUP BY ${dayExpr}, kind, ${harnessExpr}, ${versionExpr}
    ORDER BY MAX(ts) DESC
  `

  // One read transaction for both reads: a rollup committing between them would count its days twice.
  const sinceDayKey = sinceTs !== null ? toLocalDateKey(new Date(sinceTs * 1000)) : null
  const { rows, rollupRows, rollupError } = db.transaction(() => {
    const rawRows = (sinceTs !== null ? db.prepare(query).all(sinceTs) : db.prepare(query).all()) as Array<{
      day: string
      kind: string
      harness: string | null
      tg_version: string | null
      events: number
      bytes_saved: number
      tokens_saved: number
    }>
    try {
      const rollupTable = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stats_daily_rollup'`)
        .get()
      if (rollupTable === undefined) return { rows: rawRows, rollupRows: null, rollupError: null }
      const fetched = (
        sinceDayKey !== null
          ? db.prepare(`SELECT day, kind, harness, tg_version, events, bytes_saved, tokens_saved FROM stats_daily_rollup WHERE day >= ?`).all(sinceDayKey)
          : db.prepare(`SELECT day, kind, harness, tg_version, events, bytes_saved, tokens_saved FROM stats_daily_rollup`).all()
      ) as Array<{
        day: string
        kind: string
        harness: string
        tg_version: string
        events: number
        bytes_saved: number
        tokens_saved: number
      }>
      return { rows: rawRows, rollupRows: fetched, rollupError: null }
    } catch (err) {
      return { rows: rawRows, rollupRows: null, rollupError: err }
    }
  })()
  const counts: Record<string, number> = {}
  const genericHeads: Record<string, number> = {}
  let hookCalls = 0
  // Hook latency rows and generic-head counts are tallied here, outside every event bucket and the total.
  const tallyHead = (kind: string, n: number): boolean => {
    if (kind.startsWith(HOOK_KIND_PREFIX)) {
      hookCalls += n
      return true
    }
    if (!kind.startsWith(GENERIC_HEAD_KIND_PREFIX)) return false
    const head = kind.slice(GENERIC_HEAD_KIND_PREFIX.length)
    genericHeads[head] = (genericHeads[head] ?? 0) + n
    return true
  }

  for (const row of rows) {
    const bytesSaved = row.bytes_saved ?? 0
    const recorded = row.tokens_saved ?? 0
    const kind = row.kind
    if (tallyHead(kind, row.events)) continue
    // A count-only kind contributes its number to `counts` and zero tokens to everything else, so no aggregate below has to remember to exclude it. See COUNT_ONLY_KINDS for why.
    const isCount = COUNT_ONLY_KINDS.has(kind)
    if (isCount) counts[kind] = (counts[kind] ?? 0) + recorded
    const tokensSaved = isCount ? 0 : recorded

    totalEvents += row.events
    totalBytes += bytesSaved
    totalTokens += tokensSaved

    if (!byKind[kind]) {
      byKind[kind] = zeroBucket()
    }
    addBucket(byKind[kind], row.events, bytesSaved, tokensSaved)

    const dateKey = row.day
    if (!byDay[dateKey]) {
      byDay[dateKey] = zeroBucket()
    }
    addBucket(byDay[dateKey], row.events, bytesSaved, tokensSaved)

    // A NULL harness is a row written before the column existed. It is bucketed as unrecorded rather than dropped (which would make the per-harness events undercount the total) or attributed to the current harness (which would invent a measurement that was never taken).
    const harness = row.harness || HARNESS_UNRECORDED
    if (!byHarness[harness]) {
      byHarness[harness] = zeroBucket()
    }
    addBucket(byHarness[harness], row.events, bytesSaved, tokensSaved)

    const pricingVersion = row.tg_version || PRICING_VERSION_UNRECORDED
    if (!byPricingVersion[pricingVersion]) {
      byPricingVersion[pricingVersion] = zeroBucket()
    }
    addBucket(byPricingVersion[pricingVersion], row.events, bytesSaved, tokensSaved)
  }

  // Fold in stats_daily_rollup for any day this window reaches that rollupAndPruneStats already aggregated-and-deleted out of the raw `stats` table above. The two sources are disjoint by construction (rollup only ever holds rows that were literally deleted from `stats` at the moment they were summed), so adding both into the same buckets can never double-count -- including the one day that can straddle the retention cutoff, where some of that day's rows are still raw (already counted above) and the rest were already rolled up (counted here).
  if (rollupError !== null) {
    // Rolled-up days are missing from the total, so it is reported as unknown, not as a measurement.
    totalsUnknownReason = `stats_daily_rollup could not be read (${hideErrorText(extractErrorMessage(rollupError))}), so days already rolled up are not counted`
  }
  for (const r of rollupRows ?? []) {
    if (tallyHead(r.kind, r.events)) continue
    const isCount = COUNT_ONLY_KINDS.has(r.kind)
    if (isCount) counts[r.kind] = (counts[r.kind] ?? 0) + r.tokens_saved
    const tokensSaved = isCount ? 0 : r.tokens_saved
    const bytesSaved = r.bytes_saved

    totalEvents += r.events
    totalBytes += bytesSaved
    totalTokens += tokensSaved

    if (!byKind[r.kind]) byKind[r.kind] = zeroBucket()
    addBucket(byKind[r.kind]!, r.events, bytesSaved, tokensSaved)

    if (!byDay[r.day]) byDay[r.day] = zeroBucket()
    addBucket(byDay[r.day]!, r.events, bytesSaved, tokensSaved)

    const harness = r.harness || HARNESS_UNRECORDED
    if (!byHarness[harness]) byHarness[harness] = zeroBucket()
    addBucket(byHarness[harness]!, r.events, bytesSaved, tokensSaved)

    const pricingVersion = r.tg_version || PRICING_VERSION_UNRECORDED
    if (!byPricingVersion[pricingVersion]) byPricingVersion[pricingVersion] = zeroBucket()
    addBucket(byPricingVersion[pricingVersion]!, r.events, bytesSaved, tokensSaved)
  }

  const bySourceDict: Record<string, StatsBucket> = {}
  for (const [kind, bucket] of Object.entries(byKind)) {
    const source = kindToSource(kind)
    if (!bySourceDict[source]) {
      bySourceDict[source] = zeroBucket()
    }
    bySourceDict[source].events += bucket.events
    bySourceDict[source].bytes_saved += bucket.bytes_saved
    bySourceDict[source].tokens_saved += bucket.tokens_saved
  }

  const byCommandDict: Record<string, StatsBucket> = {}
  for (const [cmd, kinds] of Object.entries(COMMAND_KINDS)) {
    byCommandDict[cmd] = zeroBucket()
    for (const kind of kinds) {
      if (byKind[kind]) {
        byCommandDict[cmd].events += byKind[kind].events
        byCommandDict[cmd].bytes_saved += byKind[kind].bytes_saved
        byCommandDict[cmd].tokens_saved += byKind[kind].tokens_saved
      }
    }
  }

  const byDayList: DayRow[] = Object.entries(byDay)
    .map(([date, bucket]) => ({ ...bucket, date }))
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())

  // Always empty by design, not a bug: the `stats` table has no project-identifying column (see GLOBAL_SCHEMA_SQL), so there is no data source to aggregate by project from. Kept on StatsSummary/the `--json` output for shape compatibility — see the module docstring above.
  const byProjectList: ProjectRow[] = []

  const t1 = Date.now()
  if (t1 - t0 > 1000) {
    console.warn(`summarize took ${t1 - t0}ms (window=${windowDays}d, total=${totalEvents} rows)`)
  }

  const ignoredHints = countIgnoredHints(db, sinceTs)
  return {
    total_events: totalEvents,
    total_bytes_saved: totalBytes,
    total_tokens_saved: totalTokens,
    hook_calls: hookCalls,
    hook_calls_days_counted: hookCallsDaysCounted(windowDays),
    ...(ignoredHints !== undefined ? { hints_ignored: ignoredHints } : {}),
    by_kind: byKind,
    by_day: byDayList,
    by_project: byProjectList,
    by_source: bySourceDict,
    by_harness: byHarness,
    by_pricing_version: byPricingVersion,
    counts,
    generic_heads: genericHeads,
    by_command: Object.entries(byCommandDict)
      .map(([command, bucket]) => ({ ...bucket, command }))
      .filter((r) => r.events > 0),
    window_days: windowDays,
    totals_unknown_reason: totalsUnknownReason,
    db_missing: dbMissing,
    write_failures: readStatsWriteFailures(homeDir),
    // Left null: runStats reads lock-holders.log once and hands the holders to each surface.
    lock_holders: null,
  }
}

// True when `kind` resolves to a source through an explicit KIND_TO_SOURCE entry, the `_overhead` suffix rule, or a KIND_PREFIX_TO_SOURCE prefix. kindToSource() falls back to SOURCE_OTHER for anything unregistered, so an unregistered kind is silently misfiled rather than rejected; this predicate is what lets a guard tell "deliberately filed under other" apart from "nobody registered it".
export function isRegisteredKind(kind: string): boolean {
  if (KIND_TO_SOURCE[kind] !== undefined) return true
  if (kind.endsWith(OVERHEAD_SUFFIX) && KIND_TO_SOURCE[kind.slice(0, -OVERHEAD_SUFFIX.length)] !== undefined) return true
  return KIND_PREFIX_TO_SOURCE.some(([prefix]) => kind.startsWith(prefix))
}

/** Every explicitly registered kind name, in declaration order. Exported for the reverse registration guard: isRegisteredKind() answers "is this recorded kind known", which cannot detect the mirror failure of a registered name that no producer ever records. */
export function _registeredKinds(): string[] {
  return Object.keys(KIND_TO_SOURCE)
}

/** Every registered kind prefix, in declaration order. Companion to {@link _registeredKinds} for the reverse registration guard. */
export function _registeredKindPrefixes(): string[] {
  return KIND_PREFIX_TO_SOURCE.map(([prefix]) => prefix)
}
