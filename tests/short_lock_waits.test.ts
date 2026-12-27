/** Two writers must not wait the patient 15 s for a lock: the outline cache gives up after the stats writer's short wait, and the stats flush opens its transaction immediate. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDir } from '../src/constants.js'
import { closeAllDbs, getDb, getTelemetryDb } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import { clearOutlineListingCache, setOutlineListingCache, type OutlineListingCacheValue } from '../src/read_outline_cache.js'
import { beginStatBatch, endStatBatch, flushStatBatch, recordStat } from '../src/stats.js'

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-short-waits-'))
  clearOutlineListingCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  endStatBatch()
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function listing(): OutlineListingCacheValue {
  return {
    resolved: 'a.ts',
    displayRoot: undefined,
    filtered: [{ filePath: 'a.ts', name: 'run', kind: 'function', lineStart: 1, lineEnd: 1, body: 'export function run() {}', docstring: '', parent: '' }],
    symbolIds: [],
    preFilterCount: 1,
    refCounts: undefined,
    fullSourceBytes: 24,
    symbolsTruncated: false,
    trueSymbolCount: undefined,
    totalLines: 1,
  }
}

describe('the outline cache write', () => {
  it('waits the stats writer short wait for the write lock, then puts the connection wait back', () => {
    const dbPath = path.join(dir, 'global.db')
    const db = getDb(dbPath)
    const patientMs = Number(db.pragma('busy_timeout', { simple: true }))
    const real = db.prepare.bind(db)
    const waitsInForce: number[] = []
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      waitsInForce.push(Number(db.pragma('busy_timeout', { simple: true })))
      return real(sql)
    }) as typeof db.prepare)
    setOutlineListingCache('key-a', listing(), { dbPath })
    const writeWaits = waitsInForce.slice(0, 3)
    expect(writeWaits.length, 'the write ran its three statements').toBe(3)
    expect(Math.max(...writeWaits), 'the wait in force during the write').toBeLessThan(patientMs)
    expect(Math.max(...writeWaits)).toBeGreaterThan(0)
    expect(Number(db.pragma('busy_timeout', { simple: true })), 'the connection wait is put back').toBe(patientMs)
  })

  it('gives up quietly when another connection holds the write lock', () => {
    const dbPath = path.join(dir, 'global.db')
    getDb(dbPath)
    const holder = new Database(dbPath)
    holder.exec('BEGIN IMMEDIATE')
    try {
      expect(() => setOutlineListingCache('key-b', listing(), { dbPath })).not.toThrow()
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    const check = getDb(dbPath)
    const row = check.prepare('SELECT COUNT(*) AS n FROM outline_listing_cache').get() as { n: number }
    expect(row.n, 'nothing was saved while the lock was held').toBe(0)
  })
})

describe('the stats flush', () => {
  it('opens its transaction immediate', () => {
    const globalPath = path.join(dataDir(), 'global.db')
    getDb(globalPath)
    beginStatBatch()
    recordStat(`hook:short_waits_${process.pid}`, 1, 1)
    const db = getTelemetryDb(globalPath, 200)
    const realTransaction = db.transaction.bind(db)
    const modes: string[] = []
    vi.spyOn(db, 'transaction').mockImplementation(((fn: (...args: unknown[]) => unknown) => {
      const inner = realTransaction(fn)
      const wrapped = (...args: unknown[]) => {
        modes.push('deferred')
        return inner(...args)
      }
      wrapped.immediate = (...args: unknown[]) => {
        modes.push('immediate')
        return inner.immediate(...args)
      }
      return wrapped
    }) as unknown as typeof db.transaction)
    flushStatBatch()
    expect(modes).toEqual(['immediate'])
  })
})
