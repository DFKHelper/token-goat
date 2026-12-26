/** Read/render side of Batch S's hook wall-clock timing: `token-goat stats --hooks` and `doctor`'s Hook latency check both go through hookLatencyBreakdown(). Kept out of stats.ts on purpose. relay.ts's relayInProcess imports recordStat from stats.ts on every hook invocation, which the hook entry bundle's regression-ceiling guard (tests/guards/dist_chunks_deduped.test.ts) therefore loads eagerly for every hook call. This module is CLI/doctor-only -- nothing on the hook path calls it -- so a separate chunk keeps it out of that eager set instead of riding along with stats.ts just because it happens to read the same table. */

import type { SqliteDatabase } from './sqlite_driver.js'
import { readGlobalDb, statsHasAttributionColumns, statsHasDurationColumn, statsHasHarnessColumn, HOOK_STATS_RETENTION_DAYS } from './stats.js'
import { lockHoldersLine, readLockHolderSummary } from './db_write_marks.js'
import { countNoun } from './util.js'
import { displaySafeText } from './paths.js'

/** Nearest-rank percentile of an ascending-sorted array. 0 for an empty array. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

/** `Ns`/`Nm`/`Nh`/`Nd ago` for a duration in seconds, coarsest unit that keeps the number readable. */
export function formatAgeSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/** One (event, harness, tool) group's latency over the rows pruneHookStats has not yet aged out. */
export interface HookLatencyRow {
  event: string
  harness: string
  /** The tool the call concerned; empty when the row names none. */
  tool: string
  count: number
  median_ms: number
  p95_ms: number
  max_ms: number
  /** p95 of queue_ms over the group's rows that recorded one; null when none did. */
  queue_p95_ms: number | null
  /** Largest queue_ms over the group's rows that recorded one; null when none did. */
  queue_max_ms: number | null
  newest_ts: number
  /** ts of the group's slowest row (largest duration_ms); on a tie the newer row wins. */
  slowest_ts: number
}

/** Per-(event, harness, tool) latency: count, median, p95, max, recency, worst p95 first. Never throws. */
export function hookLatencyBreakdown(testDb?: SqliteDatabase, homeDir?: string, nowTs: number = Math.floor(Date.now() / 1000), windowDays: number = HOOK_STATS_RETENTION_DAYS): HookLatencyRow[] {
  try {
    // Rows older than the retention are pruned, so a wider window than it shows the same rows; 0 means all the retained rows.
    const spanDays = windowDays > 0 ? Math.min(windowDays, HOOK_STATS_RETENTION_DAYS) : HOOK_STATS_RETENTION_DAYS
    const db = testDb ?? readGlobalDb(homeDir)
    if (!statsHasDurationColumn(db)) return []
    const harnessExpr = statsHasHarnessColumn(db) ? "COALESCE(harness, '')" : "''"
    const attribution = statsHasAttributionColumns(db)
    const toolExpr = attribution ? "COALESCE(tool, '')" : "''"
    const queueExpr = attribution ? 'queue_ms' : 'NULL'
    const rows = db
      .prepare(
        `SELECT kind, ${harnessExpr} AS harness, ${toolExpr} AS tool, ${queueExpr} AS queue_ms, duration_ms, ts FROM stats
         WHERE kind LIKE 'hook:%' AND duration_ms IS NOT NULL AND ts >= ? ORDER BY ts DESC`,
      )
      .all(nowTs - spanDays * 86400) as Array<{ kind: string; harness: string; tool: string; queue_ms: number | null; duration_ms: number; ts: number }>
    const grouped = new Map<
      string,
      {
        event: string
        harness: string
        tool: string
        durations: number[]
        queues: number[]
        newest_ts: number
        slowest_ms: number
        slowest_ts: number
      }
    >()
    for (const row of rows) {
      const event = row.kind.slice('hook:'.length)
      const key = `${event}::${row.harness}::${row.tool}`
      let g = grouped.get(key)
      if (g === undefined) {
        g = {
          event,
          harness: row.harness,
          tool: row.tool,
          durations: [],
          queues: [],
          newest_ts: row.ts,
          slowest_ms: row.duration_ms,
          slowest_ts: row.ts,
        }
        grouped.set(key, g)
      }
      g.durations.push(row.duration_ms)
      if (row.queue_ms !== null) g.queues.push(row.queue_ms)
      if (row.ts > g.newest_ts) g.newest_ts = row.ts
      // Rows arrive newest first, so a tie on duration keeps the newer row's ts.
      if (row.duration_ms > g.slowest_ms) {
        g.slowest_ms = row.duration_ms
        g.slowest_ts = row.ts
      }
    }
    return [...grouped.values()]
      .map((g) => {
        const sorted = [...g.durations].sort((a, b) => a - b)
        const queued = [...g.queues].sort((a, b) => a - b)
        return {
          event: g.event,
          harness: g.harness,
          tool: g.tool,
          count: sorted.length,
          median_ms: percentile(sorted, 50),
          p95_ms: percentile(sorted, 95),
          max_ms: sorted[sorted.length - 1]!,
          queue_p95_ms: queued.length === 0 ? null : percentile(queued, 95),
          queue_max_ms: queued.length === 0 ? null : queued[queued.length - 1]!,
          newest_ts: g.newest_ts,
          slowest_ts: g.slowest_ts,
        }
      })
      .sort((a, b) => b.p95_ms - a.p95_ms)
  } catch {
    return []
  }
}

/** Plain-text hook latency breakdown for `token-goat stats --hooks`, worst p95 first. Always plain, with no rich/box variant to fall back from: an agent piping this must see the same text a human sees at a terminal, which is the plain-output-when-not-a-TTY rule this repo's other renderers gate on -- there is simply nothing to gate here. */
export function renderHookLatencyStats(testDb?: SqliteDatabase, homeDir?: string, windowDays: number = HOOK_STATS_RETENTION_DAYS): void {
  const spanDays = windowDays > 0 ? Math.min(windowDays, HOOK_STATS_RETENTION_DAYS) : HOOK_STATS_RETENTION_DAYS
  const rows = hookLatencyBreakdown(testDb, homeDir, undefined, windowDays)
  if (rows.length === 0) {
    console.log(`No hook latency recorded in the last ${countNoun(spanDays, 'day')} (or this database predates the duration_ms column).`)
  } else {
    const nowTs = Math.floor(Date.now() / 1000)
    console.log(`Hook latency, last ${countNoun(spanDays, 'day')} (worst p95 first):`)
    for (const r of rows) {
      const age = formatAgeSeconds(Math.max(0, nowTs - r.newest_ts))
      const queue = r.queue_p95_ms === null || r.queue_max_ms === null ? 'queue -' : `queue p95 ${r.queue_p95_ms} ms max ${r.queue_max_ms} ms`
      const slowest = formatAgeSeconds(Math.max(0, nowTs - r.slowest_ts))
      console.log(
        `  ${r.event.padEnd(22)} ${(r.harness || 'unrecorded').padEnd(12)} ${displaySafeText(r.tool || '-').padEnd(16)} n=${String(r.count).padEnd(5)} median ${String(r.median_ms).padStart(5)}ms  p95 ${String(r.p95_ms).padStart(5)}ms  max ${String(r.max_ms).padStart(6)}ms  last seen ${age}  ${queue}  slowest ${slowest}`,
      )
    }
  }
  // Who held global.db's write lock when a stats write failed, over this table's own window; absent when lock-holders.log holds no failure in it.
  const holders = readLockHolderSummary(homeDir, HOOK_STATS_RETENTION_DAYS)
  if (holders !== null) console.log(lockHoldersLine(holders, HOOK_STATS_RETENTION_DAYS))
}

/** How one harness's hook calls over the last {@link HOOK_STATS_RETENTION_DAYS} days were answered: `native` served by tg-hook through the hook server, `fallback` run by tg-hook's wrapped Node command after it could not be served (keyed by the reason tg-hook passed down in TOKEN_GOAT_NATIVE_FALLBACK), `node` run by a Node-form entry with no native client in front. */
export interface NativeHookCounts {
  native: number
  fallback: Record<string, number>
  node: number
}

/** {@link NativeHookCounts} by the `harness` column of each `hook:*` row, read off the `detail` relay.ts writes: `native`, `native-fallback:<reason>`, or nothing. An empty map on any error, a database without the harness column included, since the rows cannot then be told apart. */
export function nativeHookCounts(testDb?: SqliteDatabase, homeDir?: string, nowTs: number = Math.floor(Date.now() / 1000)): Map<string, NativeHookCounts> {
  const out = new Map<string, NativeHookCounts>()
  try {
    const db = testDb ?? readGlobalDb(homeDir)
    if (!statsHasHarnessColumn(db)) return out
    const rows = db
      .prepare(`SELECT COALESCE(harness, '') AS harness, detail, COUNT(*) AS n FROM stats WHERE kind LIKE 'hook:%' AND ts >= ? GROUP BY 1, 2`)
      .all(nowTs - HOOK_STATS_RETENTION_DAYS * 86400) as Array<{ harness: string; detail: string | null; n: number }>
    for (const row of rows) {
      let c = out.get(row.harness)
      if (c === undefined) {
        c = { native: 0, fallback: {}, node: 0 }
        out.set(row.harness, c)
      }
      if (row.detail === 'native') c.native += row.n
      else if (row.detail !== null && row.detail.startsWith('native-fallback:')) {
        const reason = row.detail.slice('native-fallback:'.length)
        c.fallback[reason] = (c.fallback[reason] ?? 0) + row.n
      } else c.node += row.n
    }
  } catch {
    out.clear()
  }
  return out
}

/** The `stats` kind `token-goat uninstall` records when it takes the Claude Code hooks out, so doctor can tell a deliberate uninstall from hooks that vanished under it. */
export const CLAUDE_HOOKS_UNINSTALLED_KIND = 'claude_hooks_uninstalled'

/** How many token-goat hooks Claude Code ran inside the hook-stats retention window and when the last one ran, plus the time of the newest recorded `token-goat uninstall` of those hooks. Null when the database cannot say: no harness column, or any read error. */
export function claudeHookActivity(testDb?: SqliteDatabase, homeDir?: string, nowTs: number = Math.floor(Date.now() / 1000)): { count: number; lastTs: number | null; uninstalledTs: number | null } | null {
  try {
    const db = testDb ?? readGlobalDb(homeDir)
    if (!statsHasHarnessColumn(db)) return null
    const hooks = db.prepare(`SELECT COUNT(*) AS n, MAX(ts) AS last FROM stats WHERE kind LIKE 'hook:%' AND harness = 'claudecode' AND ts >= ?`).get(nowTs - HOOK_STATS_RETENTION_DAYS * 86400) as { n: number; last: number | null }
    const uninstall = db.prepare('SELECT MAX(ts) AS last FROM stats WHERE kind = ?').get(CLAUDE_HOOKS_UNINSTALLED_KIND) as { last: number | null }
    return { count: hooks.n, lastTs: hooks.last, uninstalledTs: uninstall.last }
  } catch {
    return null
  }
}
