/** CLI handler for ``token-goat stats``. Thin layer over the aggregation logic in ``stats.ts``.  Adds: - ``writeRaw`` — bypass any buffering and write directly to stdout - ``renderTopSessionFiles`` — pull the in-memory session read-counts and format the top-N most-read files as a brief nudge - ``runStats`` — the CLI entry-point wiring flags to the stats module */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { summarize, type StatsSummary } from './stats.js'
import { renderStats, renderShortStats } from './stats_report.js'
import { hookLatencyBreakdown, renderHookLatencyStats } from './hook_latency.js'
import { readLockHolderSummary, scanWriteMarks } from './db_write_marks.js'
import { queryProcessStartTime } from './resident_process.js'
import { sessionsDir } from './sessions_dir.js'
import { getSessionFiles } from './session.js'
import { listSiblingSessionStates, readSessionStateFile } from './session_store.js'
import { ensureNewline } from './util.js'
import { colorStdout, stripAnsiEscapes } from './render/ansi.js'
import { displaySafeJson, displaySafeText } from './paths.js'

// ---- helpers ----------------------------------------------------------------

/** Write ``text`` directly to stdout (no colorama buffering layer needed in TS). */
export function writeRaw(text: string): void {
  const payload = colorStdout() ? text : stripAnsiEscapes(text)
  process.stdout.write(ensureNewline(payload))
}

/** Filter to entries read more than once, sort by count descending, and take the top N. Shared by {@link renderTopSessionFiles} and {@link renderTopSessionFilesFromDisk}, which each do their own source-specific extraction into {path, count} pairs before ranking. */
function rankByReadCount(entries: Array<{ path: string; count: number }>, topN: number): Array<{ path: string; count: number }> {
  return entries
    .filter((e) => e.count > 1)
    .sort((a, b) => b.count - a.count)
    .slice(0, topN)
}

/** Format ranked (path, count) entries as the "Top files this session:" block, or "" if empty. */
function formatTopFiles(ranked: Array<{ path: string; count: number }>, heading: string = 'Top files this session:'): string {
  if (ranked.length === 0) return ''
  const lines = [heading]
  for (const { path: filePath, count } of ranked) {
    const basename = path.basename(filePath)
    lines.push(`  ${count.toString().padStart(3)}x  ${displaySafeText(basename)}  (${displaySafeText(filePath)})`)
  }
  return lines.join('\n')
}

/** Return a plain-text summary of the top N most-read files in the current session.  Uses the in-memory session state (``getSessionFiles``). Returns an empty string when no file has been read more than once — single-access sessions produce no actionable nudge.  Fail-soft: errors return "". */
export function renderTopSessionFiles(topN: number = 5): string {
  try {
    const sessionFiles = getSessionFiles()
    if (sessionFiles.size === 0) return ''

    const entries = [...sessionFiles.values()].map((e) => ({ path: e.path, count: e.readCount }))
    return formatTopFiles(rankByReadCount(entries, topN))
  } catch {
    return ''
  }
}

/** Heading for the newest-file fallback, which cannot know it is showing this session's reads. */
export const MOST_RECENT_SESSION_HEADING = 'Top files, most recent session (not necessarily this one):'

/** Top-N most-read files for the session `sessionId` itself: its own blob merged with its salted subagent siblings, read counts summed per path. Returns "" when that session has read nothing more than once, and never borrows another session's files. */
export function renderTopFilesForSession(sessionId: string, topN: number = 5): string {
  try {
    const states = [readSessionStateFile(sessionId), ...listSiblingSessionStates(sessionId)]
    const totals = new Map<string, number>()
    for (const state of states) {
      if (state === null) continue
      for (const f of state.files) totals.set(f.path, (totals.get(f.path) ?? 0) + f.readCount)
    }
    return formatTopFiles(rankByReadCount([...totals].map(([p, count]) => ({ path: p, count })), topN))
  } catch {
    return ''
  }
}

/** Return the top-N most-read files from the most recently modified session JSON on disk (used when the in-process session state is empty, e.g. when ``stats`` is invoked as a standalone command). Reads {@link sessionsDir}, the same directory session_store.ts writes to; `overrideSessionsDir` exists for tests only. */
export function renderTopSessionFilesFromDisk(topN: number = 5, overrideSessionsDir?: string): string {
  try {
    const dir = overrideSessionsDir ?? sessionsDir()
    if (!fs.existsSync(dir)) return ''

    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 3)

    for (const { name } of files) {
      try {
        const raw = fs.readFileSync(path.join(dir, name), 'utf-8')
        const data = JSON.parse(raw) as Record<string, unknown>
        const filesList = data['files']
        if (!Array.isArray(filesList)) continue

        const entries = (filesList as Array<Record<string, unknown>>)
          .filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
          .filter((f) => typeof f['readCount'] === 'number')
          .map((f) => ({ path: String(f['path'] ?? ''), count: Number(f['readCount']) }))

        const rendered = formatTopFiles(rankByReadCount(entries, topN), MOST_RECENT_SESSION_HEADING)
        if (rendered === '') continue
        return rendered
      } catch {
        continue
      }
    }
    return ''
  } catch {
    return ''
  }
}

// ---- public entry point -----------------------------------------------------

export interface StatsOptions {
  /** Days to include (0 = all time). */
  windowDays?: number
  /** Emit JSON instead of human-readable output. */
  json?: boolean
  /** Home directory (injectable for tests). */
  homeDir?: string
  /** Show the full breakdown (by source/command/day) instead of just totals. */
  full?: boolean
  /** Force the rich short KPI view even when stdout isn't a TTY (e.g. piped). Without this, a non-interactive caller (every AI agent invocation) silently falls back to the flat plain-text totals dump with no way to opt into the richer view. */
  short?: boolean
  /** Explain how local savings estimates are calculated. */
  methodology?: boolean
  /** Show the per-event/per-harness hook latency breakdown (median/p95/slowest/last-seen) instead of the savings summary. */
  hooks?: boolean
}

const METHODOLOGY = {
  estimate_scope: 'Local estimate of content avoided or reduced by token-goat.',
  billing: 'They are not GitHub Copilot usage, provider-reported token consumption, or billing data.',
  byte_derived_formula: 'Most read, hook, and command entries go through savedTokensFromBytes in src/stats.ts, which is Math.round(bytes_saved / 4). Image entries are the exception: they are priced in visual tokens, not bytes.',
  filter_estimates: 'Output compressors record their filter-calculated delta, measured against what the harness would actually have delivered rather than the full command output. Image entries are priced in visual tokens (28x28-pixel patches, capped at the configured vision tier), because an image is not billed by its byte size; where the pixel dimensions are unavailable the tier ceiling is used.',
  read_command_baselines: 'A read command is credited the bytes of what it replaced, less what it printed. Naming a file (read, section, outline and the rest) replaces reading that file whole, capped at 100,000 bytes per file, about what one Read returns before it truncates. A file is credited once per session: a later call on the same file in the same session books its event and no bytes (the rule holds from the first release after 2.9.39; rows stored earlier are not rewritten). The session is the one the host names in CLAUDE_CODE_SESSION_ID or COPILOT_AGENT_SESSION_ID, and a subagent shares the credit of the session it runs in because the command cannot see which agent ran it; where no session is named, each call keeps its own credit. A search over files the caller did not name (symbol NAME, semantic) replaces a search plus a read of the one file wanted, so it is credited the largest matched file under the same cap, not every match. refs is credited the one line per reference a plain text search prints, and changed the diff it stands in for; both are shell output, so both are first cut to what the harness would have delivered of it.',
  advisory_events: 'Zero-byte, zero-token advisory events show that guidance fired, not that an agent followed it.',
  audit: 'Use stats --full or stats --json for source and command breakdowns; reconcile billing with provider-exported usage data.',
} as const

function renderMethodology(json = false): void {
  if (json) {
    process.stdout.write(`${displaySafeJson({ methodology: METHODOLOGY }, 0)}\n`)
    return
  }

  process.stdout.write([
    '# token-goat savings methodology',
    '',
    `\`tokens saved\` is a ${METHODOLOGY.estimate_scope.toLowerCase()} ${METHODOLOGY.billing}`,
    '',
    `- ${METHODOLOGY.byte_derived_formula}`,
    `- ${METHODOLOGY.read_command_baselines}`,
    `- ${METHODOLOGY.filter_estimates}`,
    `- ${METHODOLOGY.advisory_events}`,
    `- ${METHODOLOGY.audit}`,
    '',
  ].join('\n'))
}

/** Run the ``token-goat stats`` command. */

/** The object `stats --json` prints. Spelled out field by field rather than emitting the summary directly, because the JSON shape is a published surface that `src/vscode_savings.ts` and any script a user has written both parse: a field renamed inside StatsSummary must not silently rename itself on the wire. The cost of that choice is that this is a whitelist, so a new summary field ships dead here unless it is added -- which is exactly what happened to `counts`, caught only by running the built binary rather than by any of the 11,000 tests. The guard in tests/stats_json_payload_covers_summary.test.ts now fails on the next omission instead. */
export function statsJsonPayload(summary: StatsSummary): Record<string, unknown> {
  // A total that omits a source that could not be read is published as null with the reason beside it, never as the smaller number: a script that reads `total_tokens_saved` must be able to tell "unknown" from a measured zero. vscode_savings.ts already treats a non-number there as no data.
  const unknown = summary.totals_unknown_reason !== null
  return {
    total_events: unknown ? null : summary.total_events,
    total_bytes_saved: unknown ? null : summary.total_bytes_saved,
    total_tokens_saved: unknown ? null : summary.total_tokens_saved,
    hook_calls: unknown ? null : summary.hook_calls,
    hook_calls_days_counted: summary.hook_calls_days_counted,
    totals_unknown_reason: summary.totals_unknown_reason,
    db_missing: summary.db_missing,
    write_failures: summary.write_failures,
    lock_holders: summary.lock_holders,
    by_kind: summary.by_kind,
    by_day: summary.by_day,
    by_project: summary.by_project,
    by_command: summary.by_command,
    by_source: summary.by_source,
    by_harness: summary.by_harness,
    by_pricing_version: summary.by_pricing_version,
    counts: summary.counts,
    generic_heads: summary.generic_heads,
    window_days: summary.window_days,
  }
}

export function runStats(opts: StatsOptions = {}): void {
  if (opts.methodology === true) {
    renderMethodology(opts.json === true)
    return
  }
  // Scan before any holder is read, the --hooks view included: a reused pid's marker goes first.
  const lock_holder_marks = scanWriteMarks(opts.homeDir, queryProcessStartTime)
  if (opts.hooks === true) {
    if (opts.json === true) {
      const hook_latency = hookLatencyBreakdown(undefined, opts.homeDir, undefined, opts.windowDays)
      process.stdout.write(displaySafeJson({ hook_latency, lock_holder_marks }, 0) + '\n')
      return
    }
    renderHookLatencyStats(undefined, opts.homeDir, opts.windowDays)
    return
  }
  const window = opts.windowDays ?? 30
  // summarize() opens no lock-holder log: the holders are read here, once, for every surface.
  const lockHolders = readLockHolderSummary(opts.homeDir, window)

  if (opts.json === true) {
    const summary = { ...summarize(window, undefined, opts.homeDir), lock_holders: lockHolders }
    process.stdout.write(displaySafeJson({ ...statsJsonPayload(summary), lock_holder_marks }, 0) + '\n')
    return
  }

  const renderOpts: Parameters<typeof renderStats>[0] = { windowDays: window, lockHolders }
  if (opts.homeDir !== undefined) {
    renderOpts.homeDir = opts.homeDir
  }
  // `--short` always wins: it exists specifically to force the short KPI view regardless of `--full` or TTY status. Otherwise bare `stats` shows totals only; `--full` gates the existing rich/plain breakdown.
  if (opts.short === true) {
    renderShortStats({ ...renderOpts, force: true })
  } else if (opts.full === true) {
    renderStats(renderOpts)
  } else {
    renderShortStats(renderOpts)
  }

  // Inside a Claude Code session the id is in the environment, so show that session's files; the newest-file scan is only for a caller that cannot say which session it is.
  const sessionId = process.env['CLAUDE_CODE_SESSION_ID']
  const topFilesText = sessionId !== undefined && sessionId !== ''
    ? renderTopFilesForSession(sessionId, 5)
    : renderTopSessionFiles(5) || renderTopSessionFilesFromDisk(5)
  if (topFilesText) {
    writeRaw(topFilesText)
  }
}
