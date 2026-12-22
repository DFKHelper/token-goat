// Cold recordStat must not pay db.ts's 15s initialization wait for an existing initialized database. Close its cache before a second connection holds BEGIN EXCLUSIVE to exercise the cold-process path.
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

import Database from '../src/sqlite_driver.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { getGlobalDb, recordStat } from '../src/stats.js'

function statsLogPath(dir: string): string {
  return path.join(dir, 'stats-write-failed.log')
}

function readLogLines(dir: string): string[] {
  try {
    return fs.readFileSync(statsLogPath(dir), 'utf8').split('\n').filter((l) => l.length > 0)
  } catch {
    return []
  }
}

beforeEach(() => {
  clearModuleCaches()
  _testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-write-fast-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(_testDataDir, { recursive: true, force: true })
})

describe('recordStat under a real held lock, with the real busy_timeout (no override)', () => {
  it('returns within a few hundred milliseconds instead of sitting through db.ts\'s 15s indexing budget', () => {
    const dbPath = path.join(_testDataDir, 'global.db')
    // Applies the stats schema and creates the file before the lock lands, same as stats_write_failure_out_of_band.test.ts -- the lock below is the only thing standing between recordStat and a table that already exists, and getDb's own busy_timeout is left at its shipped 15000ms so this exercises the real budget, not a test-shortened one.
    getGlobalDb()
    expect(getDb(dbPath).pragma('busy_timeout', { simple: true })).toBe(15000)

    const blocker = new Database(dbPath)
    blocker.pragma('busy_timeout = 0')
    blocker.exec('BEGIN EXCLUSIVE')
    let before: number
    try {
      before = (getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM stats').get() as { n: number }).n
      closeAllDbs()

      const t0 = Date.now()
      let threw: unknown
      try {
        recordStat('read_replacement', 10, 20, undefined, 'a lost measurement')
      } catch (e) {
        threw = e
      }
      const elapsedMs = Date.now() - t0

      expect(threw, 'recordStat must never let the write failure reach its caller').toBeUndefined()
      // The ceiling is 3000ms, not 1000ms, because SQLite's default busy handler sums the sleeps it asked for rather than the time that passed, and a sleep oversleeps by a different amount on each platform. Measured on the CI runners with node 22.23.2 (a one-off probe workflow, five samples each): a 200ms budget took 201ms on Linux, 248-301ms on Windows, and 416-700ms on macOS, whose 1ms sleeps took about 5ms each; a loaded macOS shard then reached 1002ms and failed the old 1000ms bound. The regressions this test exists for still fail it: the sqlite_driver default of 5000ms and the shared connection's 15000ms both wait at least that long on every platform.
      expect(
        elapsedMs,
        `recordStat took ${elapsedMs}ms with an existing initialized database under a real held lock -- it must fail fast, not initialize through db.ts's 15000ms indexing budget`,
      ).toBeLessThan(3000)

      const lines = readLogLines(_testDataDir)
      expect(lines, 'the out-of-band log, not the database, must record the failure').toHaveLength(1)
      expect(lines[0]).toContain('read_replacement')
      expect(lines[0]).toMatch(/locked|busy/i)
    } finally {
      blocker.exec('ROLLBACK')
      blocker.close()
    }

    // The failed write stayed out of stats; read only after releasing the real lock.
    expect((getGlobalDb().prepare('SELECT COUNT(*) AS n FROM stats').get() as { n: number }).n).toBe(before)
  }, 20_000)

  it('still lets a normal write through once the lock releases', () => {
    const dbPath = path.join(_testDataDir, 'global.db')
    getGlobalDb()
    const before = (getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM stats').get() as { n: number }).n

    recordStat('read_replacement', 100, 25, undefined, 'no contention')

    const row = getDb(dbPath)
      .prepare('SELECT COUNT(*) AS n, bytes_saved, tokens_saved, detail FROM stats WHERE detail = ?')
      .get('no contention') as { n: number; bytes_saved: number; tokens_saved: number; detail: string }
    expect((getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM stats').get() as { n: number }).n).toBe(before + 1)
    expect(row.bytes_saved).toBe(100)
    expect(row.tokens_saved).toBe(25)
    expect(row.detail).toBe('no contention')
  })
})
