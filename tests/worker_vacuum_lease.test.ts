/** A daemon inside the idle VACUUM writes no heartbeat, so its pid file must still count as a live lease while a `reclaim` write mark names that same live pid, and only until the mark's age limit. HAND-DERIVED from src/index_reclaim.ts::vacuumOrDefer (withDbWriteMark(markDir, 'reclaim', vacuum)) and src/db_write_marks.ts (`<dir>/write-marks/<pid>.json` holding {pid, kind, started}). This process stands in for the daemon: it is alive and no child is started. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { WRITE_MARK_MAX_AGE_MS } from '../src/db_write_marks.js'
import { sweepKnownRoots } from '../src/index_prune.js'
import { claimWorkerPidFile, drainHeartbeatPathFor, isWorkerRunning, workerPidPath } from '../src/worker_lifecycle.js'

const UNUSED_PID = 999_999
const ONE_HOUR_MS = 3_600_000
const dirs: string[] = []

afterEach(() => {
  closeAllDbs()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function staleDaemonDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vacuum-lease-'))
  dirs.push(dir)
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  fs.writeFileSync(drainHeartbeatPathFor(dir), `${process.pid}\n`)
  const old = new Date(Date.now() - ONE_HOUR_MS)
  fs.utimesSync(workerPidPath(dir), old, old)
  fs.utimesSync(drainHeartbeatPathFor(dir), old, old)
  return dir
}

function writeMark(dir: string, mark: { pid: number; kind: string; startedAgoMs: number }): void {
  fs.mkdirSync(path.join(dir, 'write-marks'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'write-marks', `${mark.pid}.json`), JSON.stringify({ pid: mark.pid, kind: mark.kind, started: Date.now() - mark.startedAgoMs }))
}

describe('the known-roots sweep', () => {
  it('reports progress once per known root so the daemon can refresh its heartbeat between roots', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-progress-'))
    dirs.push(dir)
    const dbPath = path.join(dir, 'global.db')
    const insert = getDb(dbPath).prepare('INSERT INTO known_roots (root, last_seen_ms) VALUES (?, ?)')
    for (const name of ['a', 'b', 'c']) insert.run(path.join(dir, 'projects', name), Date.now())
    let ticks = 0
    sweepKnownRoots(dbPath, { dryRun: true, onRoot: () => { ticks += 1 } })
    expect(ticks).toBe(3)
  })
})

describe('the idle VACUUM lease', () => {
  it('keeps a live daemon whose heartbeat is stale while its own reclaim mark is live', () => {
    const dir = staleDaemonDir()
    writeMark(dir, { pid: process.pid, kind: 'reclaim', startedAgoMs: 1000 })
    expect(isWorkerRunning(dir)).toBe(true)
    expect(claimWorkerPidFile(dir, UNUSED_PID)).toBe(false)
  })

  it('replaces a daemon that has held the reclaim mark past its age limit', () => {
    const dir = staleDaemonDir()
    writeMark(dir, { pid: process.pid, kind: 'reclaim', startedAgoMs: WRITE_MARK_MAX_AGE_MS + 1000 })
    expect(isWorkerRunning(dir)).toBe(false)
    expect(claimWorkerPidFile(dir, UNUSED_PID)).toBe(true)
  })

  it('does not honour a mark that names another pid or another kind', () => {
    const other = staleDaemonDir()
    writeMark(other, { pid: process.pid + 1, kind: 'reclaim', startedAgoMs: 1000 })
    expect(claimWorkerPidFile(other, UNUSED_PID)).toBe(true)
    const kind = staleDaemonDir()
    writeMark(kind, { pid: process.pid, kind: 'worker', startedAgoMs: 1000 })
    expect(claimWorkerPidFile(kind, UNUSED_PID)).toBe(true)
  })
})
