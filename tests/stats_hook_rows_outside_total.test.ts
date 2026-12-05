// Provenance: hook: kind FORMAT-DERIVED from src/relay.ts:285; expected counts HAND-DERIVED per inserted row.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { dataDirForHome } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'
import type { SqliteDatabase } from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, summarize, toLocalDateKey } from '../src/stats.js'
import { _buildStatsDataForTest, renderShortStats, renderStats as _renderStats } from '../src/stats_report.js'
import { stripAnsiEscapes } from '../src/render/ansi.js'
import { renderStats as renderRichStats } from '../src/render/stats_renderer.js'

const DAY_SECONDS = 24 * 60 * 60

function insertStat(db: SqliteDatabase, ts: number, kind: string, bytes: number, tokens: number, harness: string): void {
  db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, ?, ?)').run(
    ts,
    kind,
    bytes,
    tokens,
    null,
    harness,
  )
}

/** Two real events and four hook latency rows, all inside the window. */
function seedMixed(db: SqliteDatabase): void {
  const now = Math.floor(Date.now() / 1000)
  insertStat(db, now, 'read_replacement', 400, 100, 'claudecode')
  insertStat(db, now, 'read_replacement', 800, 200, 'copilot_cli')
  insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
  insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
  insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
  insertStat(db, now, 'hook:post_tool_use', 0, 0, 'copilot_cli')
}

/** A token-goat home whose global stats database holds whatever `seed` writes; returns the home path. */
function seededHome(prefix: string, seed: (db: SqliteDatabase) => void): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const dataDir = dataDirForHome(home)
  fs.mkdirSync(dataDir, { recursive: true })
  const db = new Database(path.join(dataDir, 'global.db'))
  db.exec(GLOBAL_SCHEMA_SQL)
  seed(db)
  db.close()
  return home
}

/** Runs the plain-text renderer (the pipe path, not the rich terminal one) and returns what it printed. */
function captureStats(run: () => void): string {
  let output = ''
  const originalLog = console.log
  const originalIsTty = process.stdout.isTTY
  const originalForce = process.env['FORCE_COLOR']
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
  delete process.env['FORCE_COLOR']
  console.log = (msg: string) => {
    output += msg + '\n'
  }
  try {
    run()
  } finally {
    console.log = originalLog
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTty, configurable: true })
    if (originalForce === undefined) delete process.env['FORCE_COLOR']
    else process.env['FORCE_COLOR'] = originalForce
  }
  return output
}

describe('hook latency rows stay out of the event total', () => {
  const homes: string[] = []

  beforeEach(() => {
    clearModuleCaches()
  })

  afterEach(() => {
    closeAllDbs()
    clearModuleCaches()
    while (homes.length > 0) {
      const dir = homes.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts only real events in the total, and the hook rows on their own', () => {
    const home = seededHome('tg-hook-total-', seedMixed)
    homes.push(home)

    const summary = summarize(30, undefined, home)

    expect(summary.total_events, 'hook latency rows are not events').toBe(2)
    expect(summary.total_tokens_saved, 'token totals are unchanged by the hook rows').toBe(300)
    expect(summary.hook_calls, 'hook rows are counted on their own').toBe(4)
  })

  it('keeps hook rows out of every bucket, so the buckets still sum to the total', () => {
    const home = seededHome('tg-hook-buckets-', seedMixed)
    homes.push(home)

    const summary = summarize(30, undefined, home)

    expect(Object.keys(summary.by_kind).filter((k) => k.startsWith('hook:')), 'no hook kind is an event bucket').toEqual([])
    const bucketed = Object.values(summary.by_kind).reduce((n, b) => n + b.events, 0)
    expect(bucketed, 'every bucketed event is a real event').toBe(summary.total_events)
  })

  it('counts a rolled-up hook day as hook calls, not as events', () => {
    const home = seededHome('tg-hook-rollup-', (db) => {
      seedMixed(db)
      const tenDaysAgo = Math.floor(Date.now() / 1000) - 10 * DAY_SECONDS
      db.prepare(
        'INSERT INTO stats_daily_rollup (day, kind, harness, tg_version, events, bytes_saved, tokens_saved) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(toLocalDateKey(new Date(tenDaysAgo * 1000)), 'hook:pre_tool_use', 'claudecode', '', 5, 0, 0)
    })
    homes.push(home)

    const summary = summarize(30, undefined, home)

    expect(summary.total_events, 'a rolled-up hook day is not an event').toBe(2)
    expect(summary.hook_calls, 'rolled-up hook calls join the raw ones: 4 + 5').toBe(9)
  })

  it('leaves hook rows older than the window out of hook_calls', () => {
    const home = seededHome('tg-hook-window-', (db) => {
      insertStat(db, Math.floor(Date.now() / 1000) - 40 * DAY_SECONDS, 'hook:pre_tool_use', 0, 0, 'claudecode')
    })
    homes.push(home)

    expect(summarize(30, undefined, home).hook_calls, 'a 40-day-old row is outside a 30-day window').toBe(0)
  })

  it('prints the hook calls on their own line in the plain-text totals', () => {
    const home = seededHome('tg-hook-render-', seedMixed)
    homes.push(home)

    const output = captureStats(() => _renderStats({ windowDays: 30, homeDir: home }))

    expect(output, 'Total events counts only the real events').toMatch(/^Total events:\s+2$/m)
    expect(output, 'the hook calls get their own line').toMatch(/^Hook calls:\s+4$/m)
  })

  it('still prints the hook calls when the window holds no real event', () => {
    const home = seededHome('tg-hook-only-', (db) => {
      const now = Math.floor(Date.now() / 1000)
      insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
      insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
    })
    homes.push(home)

    const output = captureStats(() => _renderStats({ windowDays: 30, homeDir: home }))

    expect(output, 'a window with only hook rows is not an empty store').not.toContain('No stats')
    expect(output, 'the hook calls are still shown').toMatch(/^Hook calls:\s+2$/m)
  })

  it('prints the hook calls in the bare stats totals, the view a pipe gets by default', () => {
    const home = seededHome('tg-hook-short-', seedMixed)
    homes.push(home)

    const output = captureStats(() => renderShortStats({ windowDays: 30, homeDir: home }))

    expect(output, 'Total events counts only the real events').toMatch(/^Total events:\s+2$/m)
    expect(output, 'the bare view gets the hook calls line').toMatch(/^Hook calls:\s+4$/m)
  })

  it('shows the hook calls in the rich TTY view', () => {
    const home = seededHome('tg-hook-rich-', seedMixed)
    homes.push(home)

    const summary = summarize(30, undefined, home)
    const rendered = stripAnsiEscapes(renderRichStats(_buildStatsDataForTest(summary, 30)))

    expect(rendered, 'the rich view gets the hook calls line').toMatch(/Hook calls\s+4\b/)
  })

  it('shows hook calls as unknown in the rich view when a source could not be read', () => {
    const home = seededHome('tg-hook-rich-unknown-', seedMixed)
    homes.push(home)

    const summary = { ...summarize(30, undefined, home), totals_unknown_reason: 'stats table unreadable' }
    const rendered = stripAnsiEscapes(renderRichStats(_buildStatsDataForTest(summary, 30)))

    expect(rendered, 'an unreadable source is not shown as a number').toMatch(/Hook calls\s+unknown/)
  })

  it('shows a hook-only window in the bare stats view instead of the empty-store message', () => {
    const home = seededHome('tg-hook-short-only-', (db) => {
      const now = Math.floor(Date.now() / 1000)
      insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
      insertStat(db, now, 'hook:pre_tool_use', 0, 0, 'claudecode')
    })
    homes.push(home)

    const output = captureStats(() => renderShortStats({ windowDays: 30, homeDir: home }))

    expect(output, 'a window with only hook rows is not an empty store').not.toContain('No stats')
    expect(output, 'the hook calls are still shown').toMatch(/^Hook calls:\s+2$/m)
  })
})
