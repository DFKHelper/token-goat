/** After an idle rewrite that failed, or was skipped for lack of room, the worker waits the normal interval, remembers the time across restarts, and still asks each cycle when the refusal was only a lock. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as QueueWakerModule from '../src/queue_waker.js'
import type * as FsModule from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const clock = vi.hoisted(() => ({ nowMs: 0, onSleep: (): void => undefined }))
const statfs = vi.hoisted(() => ({ impl: null as null | (() => unknown), calls: 0 }))

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof FsModule>()
  const statfsSync = (...args: Parameters<typeof real.statfsSync>): unknown => {
    statfs.calls++
    return statfs.impl !== null ? statfs.impl() : (real.statfsSync as (...a: unknown[]) => unknown)(...args)
  }
  return { ...real, statfsSync, default: { ...real, statfsSync } }
})

vi.mock('../src/queue_waker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof QueueWakerModule>()
  return {
    ...actual,
    createQueueWaker: () => ({
      sleep: (): Promise<void> => {
        // Provenance: HAND-DERIVED. Ten minutes is past the five-minute IDLE_VACUUM_COOLDOWN_MS in src/worker.ts after one step, and a few steps stay inside the six-hour IDLE_VACUUM_INTERVAL_MS there.
        clock.nowMs += 10 * 60 * 1000
        clock.onSleep()
        return Promise.resolve()
      },
      close: (): void => undefined,
    }),
  }
})

import { closeAllDbs, getDb } from '../src/db.js'
import { runWorkerLoop } from '../src/worker.js'
import { readIdleVacuumMs, writeIdleVacuumMs } from '../src/worker_lifecycle.js'
import { runTeardown } from './helpers/strict_teardown.js'

const DAY_MS = 24 * 60 * 60 * 1000
const dirs: string[] = []

beforeEach(() => {
  clock.nowMs = 1_800_000_000_000
  clock.onSleep = (): void => undefined
  statfs.impl = null
  statfs.calls = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock.nowMs)
})

afterEach(() => {
  vi.restoreAllMocks()
  runTeardown([closeAllDbs, ...dirs.splice(0).map((d) => () => fs.rmSync(d, { recursive: true, force: true }))])
})

/** A scratch database that is almost all free pages, so the idle pass wants to VACUUM it; `vacuums` counts the VACUUM statements sent, each failing with `failWith` when given. */
function mostlyFreeDb(failWith?: Error): { dir: string; vacuums: () => number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-idle-vacuum-failed-'))
  dirs.push(dir)
  const db = getDb(path.join(dir, 'global.db'))
  db.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, body BLOB)')
  db.transaction(() => {
    const insert = db.prepare('INSERT INTO payload (body) VALUES (zeroblob(65536))')
    for (let i = 0; i < 40; i++) insert.run()
  }).immediate()
  db.prepare('DELETE FROM payload').run()
  let count = 0
  const real = db.exec.bind(db)
  vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
    if (sql === 'VACUUM') {
      count++
      if (failWith !== undefined) throw failWith
    }
    return real(sql)
  })
  return { dir, vacuums: () => count }
}

async function runCycles(dir: string, cycles: number): Promise<void> {
  let sleeps = 0
  clock.onSleep = (): void => {
    sleeps++
  }
  await runWorkerLoop(dir, 5, () => sleeps >= cycles, { pidFileGraceMs: DAY_MS, idleExitMs: DAY_MS })
}

describe('the idle vacuum after a refusal', () => {
  it('waits the normal interval after a VACUUM that started and failed', async () => {
    const { dir, vacuums } = mostlyFreeDb(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }))
    await runCycles(dir, 4)
    expect(vacuums()).toBe(1)
  })

  it('waits the normal interval after a VACUUM skipped for lack of room, without reading the disk again', async () => {
    const { dir, vacuums } = mostlyFreeDb()
    statfs.impl = () => ({ bavail: 0, bsize: 4096 })
    let readsAfterFirstPass = -1
    let sleeps = 0
    clock.onSleep = (): void => {
      sleeps++
      if (sleeps === 2) readsAfterFirstPass = statfs.calls
    }
    await runWorkerLoop(dir, 5, () => sleeps >= 4, { pidFileGraceMs: DAY_MS, idleExitMs: DAY_MS })
    expect(vacuums()).toBe(0)
    expect(readsAfterFirstPass).toBeGreaterThan(0)
    expect(statfs.calls).toBe(readsAfterFirstPass)
  })

  it('keeps asking each cycle when the refusal was only a lock', async () => {
    const { dir, vacuums } = mostlyFreeDb(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }))
    await runCycles(dir, 4)
    expect(vacuums()).toBeGreaterThan(1)
  })

  it('does not try again after a restart inside the interval', async () => {
    const { dir, vacuums } = mostlyFreeDb(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }))
    await runCycles(dir, 3)
    expect(vacuums()).toBe(1)
    await runCycles(dir, 3)
    expect(vacuums()).toBe(1)
  })
})

describe('the stored time of the last idle rewrite', () => {
  it('reads back what was written and treats a time in the future as absent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-idle-vacuum-stamp-'))
    dirs.push(dir)
    expect(readIdleVacuumMs(dir, 1000)).toBe(0)
    writeIdleVacuumMs(dir, 900)
    expect(readIdleVacuumMs(dir, 1000)).toBe(900)
    writeIdleVacuumMs(dir, 5000)
    expect(readIdleVacuumMs(dir, 1000)).toBe(0)
  })
})
