/** Renders the `token-goat stats` report from a {@link StatsSummary}: the plain-text totals and breakdown printed to a pipe, and the payload the rich ANSI renderer in render/stats_renderer.ts draws on a terminal. stats.ts records the rows, keeps the table and aggregates it; this module only formats what `summarize` returns. The hooks import stats.ts to record a stat on nearly every tool call and never render a report, so the rich renderer stays off the hook entry's eager set. */

import { renderStats as richRenderStats } from './render/stats_renderer.js'
import { fmtBytes } from './render/ansi.js'
import { displaySafeText } from './paths.js'
import { hideErrorText } from './secret_redact.js'
import type { StatsData } from './render/types.js'
import { lockHoldersLine, type LockHolderSummary } from './db_write_marks.js'
import { PRICING_VERSION_UNRECORDED, hasMixedPricingEras, hookCallsCoverFewerDays, hookCallsDaysCounted, noStatsMessage, statsWriteFailuresLine, summarize, toLocalDateKey, type StatsSummary } from './stats.js'
import { countNoun } from './util.js'
import { checkInstructionGates } from './cli_doctor_guidance.js'
import { VERSION } from './version.js'

const _BYTES_MODE_ONLY_KINDS = new Set(['webfetch_image', 'gdrive_image'])

/** The short totals block shared by the plain-text and short-default renderers. */
/** The `Stale answers:` totals line, from the `stale_served:` kinds recordStaleServed books, or nothing when there are none in the window. */
function staleAnswersLine(summary: StatsSummary): string[] {
  const changed = summary.by_kind['stale_served:stale']?.events ?? 0
  const deleted = summary.by_kind['stale_served:deleted']?.events ?? 0
  if (changed + deleted === 0) return []
  return [`Stale answers:  ${changed + deleted} (${changed} changed on disk, ${deleted} deleted)`]
}

/** The ten most-run command heads on the generic bash filter, or nothing. Run counts, never savings. */
function genericHeadsLines(summary: StatsSummary): string[] {
  const top = Object.entries(summary.generic_heads)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
  if (top.length === 0) return []
  return [
    '',
    '## Commands with no dedicated filter',
    '  Counts of runs through the generic filter, not savings.',
    ...top.map(([head, n]) => `  ${displaySafeText(head).padEnd(18)} ${n.toString().padStart(6)} runs`),
  ]
}

/** The rich renderer has no slot for the section, so it follows the drawn report as plain lines. */
function _printGenericHeads(summary: StatsSummary): void {
  const lines = genericHeadsLines(summary)
  if (lines.length > 0) console.log(lines.join('\n'))
}

/** True when the report must not show the summary's totals as numbers: they omit a source that could not be read (see StatsSummary.totals_unknown_reason). An absent database is not this case, because the empty-store message already says it. */
function _totalsUnknown(summary: StatsSummary): boolean {
  return summary.totals_unknown_reason !== null && !summary.db_missing
}

function _totalsLines(summary: StatsSummary): string[] {
  const unknown = _totalsUnknown(summary)
  return [
    '# token-goat stats',
    `Total events:   ${unknown ? `unknown (${hideErrorText(summary.totals_unknown_reason ?? '')})` : summary.total_events}`,
    `Bytes saved:    ${unknown ? 'unknown (see Total events)' : fmtBytes(summary.total_bytes_saved)}`,
    `Tokens saved:   ${unknown ? 'unknown (see Total events)' : summary.total_tokens_saved}`,
    `Hook calls:     ${unknown ? 'unknown (see Total events)' : summary.hook_calls}`,
    // Hook rows are pruned after the kept days, so under a longer window the number above counts fewer days than the window says; the line below says how many.
    ...(!unknown && hookCallsCoverFewerDays(summary.window_days) ? [`Hook window:    last ${countNoun(hookCallsDaysCounted(summary.window_days), 'day')} (older hook calls are not kept)`] : []),
    // Disclosure, not a correction: `total_tokens_saved` above sums rows written under whichever pricing formula was live when each was recorded, and `tg_version` cannot be read back into "which formula" for a row from before this disclosure existed (PRICING_VERSION_UNRECORDED is the overwhelming majority of all-time rows). Excluding those rows from the headline would discard nearly the whole figure rather than fix it, so the honest move is to keep the sum and say plainly that it spans more than one era, not to quietly present a mixed total as single-formula.
    ...(hasMixedPricingEras(summary)
      ? [
          `Pricing note:   totals mix ${countNoun(Object.keys(summary.by_pricing_version).length, 'tg_version era')} ` +
            `(${countNoun(summary.by_pricing_version[PRICING_VERSION_UNRECORDED]?.events ?? 0, 'row')} unrecorded); ` +
            `see \`token-goat stats --json\` -> by_pricing_version for the breakdown`,
        ]
      : []),
    // Printed on its own line, below the token total and never inside it, because it counts placeholders rather than tokens. Omitted entirely when nothing was redacted, so the line is information rather than a permanent zero. See COUNT_ONLY_KINDS.
    ...(summary.counts['secret_redacted']
      ? [`Secrets hidden: ${summary.counts['secret_redacted']} (a count, not tokens)`]
      : []),
    // Omitted when nothing was served stale, like the line above. Counts answers, not tokens, so it stays out of the totals.
    ...staleAnswersLine(summary),
    `Window:         ${summary.window_days > 0 ? `${summary.window_days} days` : 'all time'}`,
    // A gap in the numbers above is explained here and nowhere else: recordStat is best-effort and never tells its caller a write was lost.
    ...(summary.write_failures !== null ? [statsWriteFailuresLine(summary.write_failures)] : []),
    // Who held the lock when those writes failed; present only when lock-holders.log has a failure in the window.
    ...(summary.lock_holders !== null ? [lockHoldersLine(summary.lock_holders, summary.window_days)] : []),
  ]
}

/** Whether stats output should use the rich, ANSI-colored renderer. `isTTY === true` is an explicit, unambiguous terminal -- always rich. `isTTY` is `undefined` for every non-TTY stdout (a pipe, a redirected file, or an agent harness reading the child's stdout, not just a real terminal -- Node leaves the property unset on any stream that isn't a TTY), so treating `undefined` as rich sent 80KB of ANSI box-table output through `token-goat stats --full | ...` and overflowed a harness's output cap; only an explicit `FORCE_COLOR` (set and not `'0'`) can opt a non-TTY stream into rich output. */
export function _useRichStats(): boolean {
  if (process.env['NO_COLOR']) return false
  if (process.stdout.isTTY === true) return true
  const forceColor = process.env['FORCE_COLOR']
  return forceColor !== undefined && forceColor !== '0'
}

/** The rich renderer has no slot for the write-failure note, so it follows the drawn report as one plain line. */
function _printWriteFailures(summary: StatsSummary): void {
  if (summary.write_failures !== null) console.log(statsWriteFailuresLine(summary.write_failures))
  if (summary.lock_holders !== null) console.log(lockHoldersLine(summary.lock_holders, summary.window_days))
}

function _renderShortTotals(summary: StatsSummary): void {
  const lines = [
    ..._totalsLines(summary),
    ...genericHeadsLines(summary),
    '',
    "Run `token-goat stats --full` for the full breakdown (by source, by command, by day).",
  ]
  console.log(lines.join('\n'))
}

function _plainTextStats(summary: StatsSummary): void {
  const lines: string[] = _totalsLines(summary)

  if (Object.keys(summary.by_source).length > 0) {
    lines.push('', '## By Source')
    const sources = Object.entries(summary.by_source)
      .filter(([, b]) => b.events > 0)
      .sort((a, b) => b[1].tokens_saved - a[1].tokens_saved)
    for (const [source, bucket] of sources) {
      lines.push(
        `  ${source.padEnd(8)} ${bucket.events.toString().padStart(6)} events  ${fmtBytes(bucket.bytes_saved).padStart(8)}  ${bucket.tokens_saved.toString().padStart(8)} tokens`,
      )
    }
  }

  // Only worth printing once there is something to compare. A single-harness install would just read "claudecode: 100% of the total already printed above", and a lone `unrecorded` bucket says only that these rows predate the column -- neither is information.
  const harnesses = Object.entries(summary.by_harness)
    .filter(([, b]) => b.events > 0)
    .sort((a, b) => b[1].tokens_saved - a[1].tokens_saved)
  if (harnesses.length > 1) {
    lines.push('', '## By Harness')
    for (const [harness, bucket] of harnesses) {
      lines.push(
        `  ${harness.padEnd(22)} ${bucket.events.toString().padStart(6)} events  ${fmtBytes(bucket.bytes_saved).padStart(8)}  ${bucket.tokens_saved.toString().padStart(8)} tokens`,
      )
    }
  }

  if (summary.by_command.length > 0) {
    lines.push('', '## By Command')
    for (const row of summary.by_command) {
      lines.push(
        `  ${displaySafeText(row.command).padEnd(12)} ${row.events.toString().padStart(6)} events  ${fmtBytes(row.bytes_saved).padStart(8)}  ${row.tokens_saved.toString().padStart(8)} tokens`,
      )
    }
  } else {
    // Hints were shown and ignored but no direct command was ever invoked -- surface this as a gap instead of letting the section vanish silently (see CHANGELOG). Only ignored rows count: a hint that was followed, suppressed or is still pending is not "not acted on".
    const ignored = summary.hints_ignored ?? 0
    if (ignored > 0) {
      lines.push(
        '',
        '## By Command',
        `  0 direct command invocations this window -- ${countNoun(ignored, 'hint')} ignored.`,
        '  Run token-goat symbol/read/section/semantic/outline/skeleton directly to capture these savings.',
      )
    }
  }

  const recentDays = _daysWithinLast(summary.by_day, 7)
  if (recentDays.length > 0) {
    lines.push('', '## Last 7 Days')
    for (const row of recentDays) {
      lines.push(
        `  ${row.date} ${row.events.toString().padStart(6)} events  ${fmtBytes(row.bytes_saved).padStart(8)}  ${row.tokens_saved.toString().padStart(8)} tokens`,
      )
    }
  }

  if (summary.by_day.length > 0 && recentDays.length === 0) lines.push('', 'No events in the last 7 days.')

  lines.push(...genericHeadsLines(summary))
  console.log(lines.join('\n'))
}

/** The rows of `by_day` whose local calendar date falls in the last `days` days, today included: the same local dates `by_day` is keyed by (toLocalDateKey), compared as text because the keys are zero-padded. The rows keep their order. */
function _daysWithinLast<T extends { date: string }>(byDay: readonly T[], days: number, now: Date = new Date()): T[] {
  const first = toLocalDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)))
  return byDay.filter((d) => d.date >= first)
}

/** Build the StatsData payload consumed by the rich TTY renderer from a StatsSummary. */
/** Test seam for the builder: exported so a test can pin summarize -> build -> render as one chain. */
export const _buildStatsDataForTest = (summary: StatsSummary, windowDays: number, rootDir?: string): StatsData =>
  _buildStatsData(summary, windowDays, rootDir)

/** True when the instruction-gate check finds no gate for `rootDir`; false when it finds one or cannot run, so the advice never names a repair the check did not call for. */
function _gateMissing(rootDir: string | undefined): boolean {
  try {
    return checkInstructionGates(rootDir).status !== 'ok'
  } catch {
    return false
  }
}

function _buildStatsData(summary: StatsSummary, windowDays: number, rootDir?: string): StatsData {
  const now = new Date()
  const periodStart =
    windowDays > 0 ? new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000) : new Date(0)

  // Build sparklines from by_day (reverse from newest-first to oldest-first)
  const sparkDays = _daysWithinLast(summary.by_day, 30, now).reverse()
  const sparklines =
    sparkDays.length > 1
      ? {
          events: sparkDays.map((d) => d.events),
          bytes: sparkDays.map((d) => d.bytes_saved),
          tokens: sparkDays.map((d) => d.tokens_saved),
        }
      : null

  return {
    period_start: periodStart,
    period_end: now,
    version: VERSION,
    window_label: windowDays > 0 ? `last ${countNoun(windowDays, 'day')}` : 'all time',
    ...(summary.hints_ignored !== undefined ? { hints_ignored: summary.hints_ignored } : {}),
    ...((summary.hints_ignored ?? 0) > 0 ? { gate_missing: _gateMissing(rootDir) } : {}),
    totals: {
      events: summary.total_events,
      bytes: summary.total_bytes_saved,
      tokens: summary.total_tokens_saved,
      hook_calls: _totalsUnknown(summary) ? null : summary.hook_calls,
      ...(hookCallsCoverFewerDays(windowDays) ? { hook_calls_days: hookCallsDaysCounted(windowDays) } : {}),
      sparklines,
    },
    by_kind: Object.entries(summary.by_kind)
      .map(([kind, bucket]) => ({
        kind,
        bytes: bucket.bytes_saved,
        tokens: bucket.tokens_saved,
        events: bucket.events,
        bytes_mode_only: _BYTES_MODE_ONLY_KINDS.has(kind),
      }))
      .sort((a, b) => b.bytes - a.bytes),
    by_day: summary.by_day.map((d) => ({
      date: d.date,
      bytes: d.bytes_saved,
      tokens: d.tokens_saved,
      events: d.events,
    })),
    by_project: [],
    by_source: Object.entries(summary.by_source)
      .filter(([, b]) => b.events > 0)
      .map(([source, bucket]) => ({
        source,
        bytes: bucket.bytes_saved,
        tokens: bucket.tokens_saved,
        events: bucket.events,
      }))
      .sort((a, b) => b.bytes - a.bytes),
    by_command: summary.by_command.map((c) => ({
      command: c.command,
      bytes: c.bytes_saved,
      tokens: c.tokens_saved,
      events: c.events,
    })),
    by_harness: Object.entries(summary.by_harness)
      .filter(([, b]) => b.events > 0)
      .map(([harness, bucket]) => ({
        harness,
        bytes: bucket.bytes_saved,
        tokens: bucket.tokens_saved,
        events: bucket.events,
      }))
      .sort((a, b) => b.bytes - a.bytes),
  }
}

type StatsRenderOpts = { windowDays?: number; homeDir?: string; lockHolders?: LockHolderSummary | null; rootDir?: string }

// runStats reads the holders once and passes them in; summarize() no longer reads lock-holders.log.
function summarizeWithHolders(windowDays: number, opts: StatsRenderOpts | undefined): StatsSummary {
  return { ...summarize(windowDays, undefined, opts?.homeDir), lock_holders: opts?.lockHolders ?? null }
}

/** Bare ``token-goat stats`` default: totals + hints only, no by-source/ by-command/by-day breakdown. On a TTY this uses the same rich header + KPI section as ``--full`` (just without the detail sections); on a pipe it stays flat plain text. */
export function renderShortStats(opts?: StatsRenderOpts & { force?: boolean }): void {
  const windowDays = opts?.windowDays ?? 30
  const summary = summarizeWithHolders(windowDays, opts)

  if (summary.total_events === 0 && summary.hook_calls === 0 && !_totalsUnknown(summary)) {
    console.log(noStatsMessage(windowDays, opts?.homeDir))
    return
  }

  // `force` (wired from `--short`) bypasses only the TTY/CI half of the gate -- an agent caller invoking through a pipe has no isTTY signal to spoof, so this is the only way it can reach the richer KPI view without reverse-engineering _useRichStats. NO_COLOR still wins even when forced: an explicit no-color preference should never be overridden. The rich renderer draws the totals as numbers, so a summary whose totals are unknown takes the text path, which can say so.
  const useTty = _totalsUnknown(summary) ? false : process.env['NO_COLOR'] ? false : opts?.force === true ? true : _useRichStats()
  if (!useTty) {
    _renderShortTotals(summary)
    return
  }

  const statsData = _buildStatsData(summary, windowDays, opts?.rootDir)
  process.stdout.write(richRenderStats(statsData, { short: true }) + '\n')
  _printGenericHeads(summary)
  _printWriteFailures(summary)
}

export function renderStats(opts?: StatsRenderOpts): void {
  const windowDays = opts?.windowDays ?? 30
  const summary = summarizeWithHolders(windowDays, opts)

  if (summary.total_events === 0 && summary.hook_calls === 0 && !_totalsUnknown(summary)) {
    console.log(noStatsMessage(windowDays, opts?.homeDir))
    return
  }

  const useTty = _totalsUnknown(summary) ? false : _useRichStats()
  if (!useTty) {
    _plainTextStats(summary)
    return
  }

  const statsData = _buildStatsData(summary, windowDays, opts?.rootDir)
  process.stdout.write(richRenderStats(statsData) + '\n')
  _printGenericHeads(summary)
  _printWriteFailures(summary)
}
