import * as fs from 'node:fs'
import type * as FsModule from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { reclaimIndex, reclaimNotes } from '../src/index_reclaim.js'

const statfs = vi.hoisted(() => ({ impl: null as null | (() => unknown) }))

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof FsModule>()
  const statfsSync = (...args: Parameters<typeof real.statfsSync>): unknown => (statfs.impl !== null ? statfs.impl() : (real.statfsSync as (...a: unknown[]) => unknown)(...args))
  return { ...real, statfsSync, default: { ...real, statfsSync } }
})

// HAND-DERIVED: temp_store values are 0 default, 1 file, 2 memory (https://www.sqlite.org/pragma.html#pragma_temp_store).
const MEMORY = 2
const FILE = 1

let dir: string
let dbPath: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reclaim-temp-'))
  dbPath = path.join(dir, 'scratch.db')
})

afterEach(() => {
  vi.restoreAllMocks()
  statfs.impl = null
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Wrap the shared connection's exec so each VACUUM records the temp_store in force at that moment and then fails or runs as asked. */
function watchVacuum(failWith?: Error): { seen: number[]; ran: () => number } {
  const db = getDb(dbPath)
  const seen: number[] = []
  const real = db.exec.bind(db)
  vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
    if (sql === 'VACUUM') {
      seen.push(Number(db.pragma('temp_store', { simple: true })))
      if (failWith !== undefined) throw failWith
    }
    return real(sql)
  })
  return { seen, ran: () => seen.length }
}

const tempStore = (): number => Number(getDb(dbPath).pragma('temp_store', { simple: true }))

describe('VACUUM keeps its copy out of memory', () => {
  it('builds the copy in a file, then puts the memory setting back', () => {
    expect(tempStore()).toBe(MEMORY)
    const w = watchVacuum()
    reclaimIndex(dbPath)
    expect(w.seen).toEqual([FILE])
    expect(tempStore()).toBe(MEMORY)
  })

  it('puts the setting back when the VACUUM is deferred on a lock', () => {
    const w = watchVacuum(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }))
    expect(reclaimIndex(dbPath).vacuumDeferred).toBe(true)
    expect(w.seen).toEqual([FILE])
    expect(tempStore()).toBe(MEMORY)
  })

  it('puts the setting back when the VACUUM fails for another reason', () => {
    const w = watchVacuum(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }))
    expect(() => reclaimIndex(dbPath)).toThrow('disk I/O error')
    expect(w.seen).toEqual([FILE])
    expect(tempStore()).toBe(MEMORY)
  })
})

describe('VACUUM checks for room first', () => {
  it('defers without trying when the disk has less free than the used pages', () => {
    const w = watchVacuum()
    statfs.impl = () => ({ bavail: 0, bsize: 4096 })
    const res = reclaimIndex(dbPath)
    expect(w.ran()).toBe(0)
    expect(res.vacuumDeferred).toBe(true)
    expect(res.vacuumShortOfRoom?.freeBytes).toBe(0)
    expect(res.vacuumShortOfRoom?.neededBytes).toBeGreaterThan(0)
    const note = reclaimNotes(res, 'scratch.db').join('\n')
    expect(note).toContain('not enough free disk space')
    expect(note).not.toContain('exclusive lock')
  })

  it('a lock deferral carries no room figures', () => {
    watchVacuum(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }))
    expect(reclaimIndex(dbPath).vacuumShortOfRoom).toBeUndefined()
  })

  it('still vacuums when the free-space reading fails', () => {
    const w = watchVacuum()
    statfs.impl = () => {
      throw new Error('statfs unsupported')
    }
    expect(reclaimIndex(dbPath).vacuumDeferred).toBe(false)
    expect(w.ran()).toBe(1)
  })
})
