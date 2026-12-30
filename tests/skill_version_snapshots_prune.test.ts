// skill_version_snapshots gets one row per session; the worker's stats maintenance pass is what bounds it. Counts and ages below are HAND-DERIVED from the wanted limits (180 days after notification, newest 2000 rows, at most 1000 removed per pass), not read off the implementation.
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
import { getGlobalDb } from '../src/stats.js'
import { runWorkerLoop } from '../src/worker.js'

const KEEP_NEWEST = 2000
const BATCH = 1000
const DAY_S = 86_400
const nowS = (): number => Math.floor(Date.now() / 1000)

function seed(rows: Array<{ id: string; notifiedAt: number | null }>): void {
  const db = getGlobalDb()
  const insert = db.prepare(`INSERT INTO skill_version_snapshots (session_id, skill_name, loaded_version, loaded_commands_json, notified_at) VALUES (?, 'token-goat', '0.0.1', '[]', ?)`)
  db.exec('BEGIN')
  try {
    for (const r of rows) insert.run(r.id, r.notifiedAt)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function ids(): Set<string> {
  const rows = getGlobalDb().prepare('SELECT session_id FROM skill_version_snapshots').all() as Array<{ session_id: string }>
  return new Set(rows.map((r) => r.session_id))
}

/** One pass of the real worker loop: no injected callback, one iteration, then idle exit. */
function runOnePass(): Promise<void> {
  return runWorkerLoop(dataDir(), 5, () => false, { pidFileGraceMs: 60_000, idleExitMs: 0 })
}

describe('skill version snapshot rows are bounded by the worker maintenance pass', () => {
  beforeEach(() => {
    clearModuleCaches()
    _testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-skill-snap-prune-'))
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(_testDataDir, { recursive: true, force: true })
  })

  it('removes rows notified long ago and keeps a recent one and an unnotified one', async () => {
    seed([
      { id: 'old-notified', notifiedAt: nowS() - 200 * DAY_S },
      { id: 'recent-notified', notifiedAt: nowS() - 10 * DAY_S },
      { id: 'live-unnotified', notifiedAt: null },
    ])
    await runOnePass()
    expect(ids()).toEqual(new Set(['recent-notified', 'live-unnotified']))
  })

  it('keeps the newest rows by insertion order and removes the older excess, at most one batch per pass', async () => {
    const total = KEEP_NEWEST + BATCH + 500
    seed(Array.from({ length: total }, (_, i) => ({ id: `s${String(i).padStart(5, '0')}`, notifiedAt: null })))
    await runOnePass()
    const left = ids()
    expect(left.size, 'one pass removes one batch of the excess and no more').toBe(total - BATCH)
    expect(left.has('s00000'), 'the oldest row goes first').toBe(false)
    expect(left.has(`s${String(BATCH).padStart(5, '0')}`), 'the row after the batch stays for the next pass').toBe(true)
    expect(left.has(`s${String(total - 1).padStart(5, '0')}`), 'the newest row is kept').toBe(true)
  })
})
