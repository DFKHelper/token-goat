// Stats retention runs from the worker loop's default path (no injected callback), never from a stat write.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let _testDataDir: string

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    dataDir: () => _testDataDir,
  }
})

import { dataDir } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { openStatsDb } from '../src/stats_store.js'
import { HOOK_STATS_RETENTION_DAYS, recordStat } from '../src/stats.js'
import { runWorkerLoop } from '../src/worker.js'

// Mirrors HOOK_STATS_PRUNE_BATCH_ROWS and HOOK_STATS_PRUNE_MAX_BATCHES in src/stats.ts, which are not exported.
const HOOK_BATCH_ROWS = 5000
const HOOK_BATCHES_PER_PASS = 20
const PER_PASS_CAP = HOOK_BATCH_ROWS * HOOK_BATCHES_PER_PASS
// Mirrors STATS_ROLLUP_INTERVAL_MS in src/stats.ts (6 h), which is not exported.
const ROLLUP_INTERVAL_MS = 6 * 60 * 60 * 1000
const DAY_S = 86_400

const nowS = (): number => Math.floor(Date.now() / 1000)
const oldTs = (): number => nowS() - 30 * DAY_S
const cutoffTs = (): number => nowS() - HOOK_STATS_RETENTION_DAYS * DAY_S

function seedRows(kind: string, rows: number, ts: number): void {
  const db = openStatsDb()
  const insert = db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail) VALUES (?, ?, 0, 0, NULL)')
  db.exec('BEGIN')
  try {
    for (let i = 0; i < rows; i++) insert.run(ts, kind)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  } finally {
    db.close()
  }
}

function countWhere(where: string): number {
  const db = openStatsDb()
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM stats WHERE ${where}`).get() as { c: number }
    return row.c
  } finally {
    db.close()
  }
}

/** One pass of the real worker loop: no injected callback, one iteration, then idle exit. */
function runOnePass(): Promise<void> {
  return runWorkerLoop(dataDir(), 5, () => false, { pidFileGraceMs: 60_000, idleExitMs: 0 })
}

describe('stats retention runs from the worker loop, not from a stat write', () => {
  beforeEach(() => {
    clearModuleCaches()
    _testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-maint-worker-'))
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(_testDataDir, { recursive: true, force: true })
  })

  it('a hook stat write leaves old hook rows in place', () => {
    seedRows('hook:synthetic', 10, oldTs())

    recordStat('read_replacement', 0, 0)

    expect(countWhere("kind = 'read_replacement'"), 'the stat write itself must land').toBe(1)
    expect(countWhere("kind LIKE 'hook:%'"), 'recordStat must not run the hook prune: a delete pass on the hook path makes every hook call pay for it').toBe(10)
  })

  it('one worker pass deletes at most the per-pass cap of old hook rows, and leaves other rows alone', async () => {
    seedRows('hook:synthetic', PER_PASS_CAP + 1000, oldTs())
    seedRows('read_replacement', 3, oldTs())
    seedRows('hook:synthetic', 5, nowS())

    await runOnePass()

    expect(countWhere(`kind LIKE 'hook:%' AND ts < ${cutoffTs()}`), 'one pass must delete exactly the cap (20 batches of 5000) and leave the rest for the next pass').toBe(1000)
    expect(countWhere("kind = 'read_replacement'"), 'old non-hook rows are not the hook prune to delete').toBe(3)
    expect(countWhere(`kind LIKE 'hook:%' AND ts >= ${cutoffTs()}`), 'hook rows inside the retention window survive').toBe(5)
  })

  it('a second pass inside the 6-hour throttle deletes nothing; a pass after the window runs the prune', async () => {
    seedRows('hook:synthetic', PER_PASS_CAP + 1000, oldTs())
    await runOnePass()
    expect(countWhere("kind LIKE 'hook:%'"), 'the first pass leaves the remainder').toBe(1000)

    await runOnePass()
    expect(countWhere("kind LIKE 'hook:%'"), 'the throttle must hold a second pass inside the window').toBe(1000)

    const stats = openStatsDb()
    try {
      stats.prepare('UPDATE stats_maintenance SET last_rollup_ts = ? WHERE id = 1').run(Date.now() - ROLLUP_INTERVAL_MS - 60_000)
    } finally {
      stats.close()
    }
    await runOnePass()
    expect(countWhere("kind LIKE 'hook:%'"), 'a pass after the throttle window must delete the remainder').toBe(0)
  })
})
