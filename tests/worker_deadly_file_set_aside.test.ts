// HAND-DERIVED: a record of the file being indexed, left by a dead daemon, counts one strike for that file and content; a second death on the same content sets it aside (counted, named in the worker log and doctor), the rest of the queue is indexed, and an orderly end leaves no record.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { checkDirtyQueueHealth } from '../src/cli_doctor_index.js'
import { closeDb, getDb } from '../src/db.js'
import { appendDirtyQueuePaths } from '../src/dirty_queue.js'
import { fingerprintFile } from '../src/fingerprint.js'
import { processDirtyBatch, runWorkerLoop, type WorkerRetirePolicy } from '../src/worker.js'
import { readSetAside, workerErrorLogPath, workerPidPath } from '../src/worker_lifecycle.js'

const DEAD_PID = 999_999
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeDb(path.join(dir, 'global.db'))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function retirePolicy(): WorkerRetirePolicy {
  let clock = 0
  return {
    pidFileGraceMs: 60_000,
    idleExitMs: 60_000,
    rssRetireBytes: 0,
    memoryRssBytes: () => 0,
    maxLifetimeMs: 60_000,
    maxRssBytes: Number.MAX_SAFE_INTEGER,
    clockMs: () => (clock += 1_000),
    rssBytes: () => 0,
  }
}

function project(): { dir: string; files: Record<'a' | 'b' | 'c', string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-set-aside-'))
  dirs.push(dir)
  fs.mkdirSync(path.join(dir, '.git'))
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  const files = { a: path.join(dir, 'deadlyA.ts'), b: path.join(dir, 'fineB.ts'), c: path.join(dir, 'fineC.ts') }
  fs.writeFileSync(files.a, 'export const deadlyAlpha = 1\n')
  fs.writeFileSync(files.b, 'export const fineBravo = 2\n')
  fs.writeFileSync(files.c, 'export const fineCharlie = 3\n')
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  return { dir, files }
}

function leaveRecord(dir: string, file: string): void {
  fs.writeFileSync(path.join(dir, 'queue', 'in-flight.json'), JSON.stringify({ pid: DEAD_PID, path: file, sha: fingerprintFile(file) }))
}

function leaveStrike(dir: string, file: string): void {
  fs.writeFileSync(path.join(dir, 'queue', 'set-aside.json'), JSON.stringify({ [file]: { sha: fingerprintFile(file), strikes: 1, setAside: false, skipped: 0 } }))
}

function symbolCount(dir: string, name: string): number {
  const row = getDb(path.join(dir, 'global.db')).prepare('SELECT COUNT(*) AS n FROM symbols WHERE name = ?').get(name) as { n: number }
  return row.n
}

async function runCycles(dir: string, cycles: number): Promise<void> {
  let checks = 0
  await runWorkerLoop(dir, 1, () => ++checks > cycles, retirePolicy())
}

describe('a file that keeps killing the daemon', () => {
  it('is set aside when a dead daemon left its record for the second time, and the rest of the queue is indexed', async () => {
    const { dir, files } = project()
    leaveStrike(dir, files.a)
    leaveRecord(dir, files.a)
    appendDirtyQueuePaths(dir, [files.a, files.b, files.c])
    await runCycles(dir, 2)
    expect(symbolCount(dir, 'fineBravo')).toBe(1)
    expect(symbolCount(dir, 'fineCharlie')).toBe(1)
    expect(symbolCount(dir, 'deadlyAlpha'), 'the deadly file is not indexed').toBe(0)
    const aside = readSetAside(dir)
    expect(Object.values(aside).filter((entry) => entry.setAside)).toHaveLength(1)
    expect(fs.readFileSync(workerErrorLogPath(dir), 'utf8')).toContain('deadlyA.ts')
    expect(fs.existsSync(path.join(dir, 'queue', 'in-flight.json'))).toBe(false)
    const doctor = checkDirtyQueueHealth(dir)
    expect(doctor.status).toBe('warn')
    expect(doctor.message).toContain('deadlyA.ts')
  })

  it('gets one retry after the first death', async () => {
    const { dir, files } = project()
    leaveRecord(dir, files.a)
    appendDirtyQueuePaths(dir, [files.a, files.b, files.c])
    await runCycles(dir, 2)
    expect(symbolCount(dir, 'deadlyAlpha')).toBe(1)
    expect(symbolCount(dir, 'fineBravo')).toBe(1)
    expect(Object.values(readSetAside(dir)).filter((entry) => entry.setAside)).toHaveLength(0)
    expect(readSetAside(dir), 'a retry that indexes clears its strike').toEqual({})
  })

  it('is tried again once its content changes', async () => {
    const { dir, files } = project()
    leaveStrike(dir, files.a)
    leaveRecord(dir, files.a)
    appendDirtyQueuePaths(dir, [files.a])
    await runCycles(dir, 2)
    expect(symbolCount(dir, 'deadlyAlpha')).toBe(0)
    fs.writeFileSync(files.a, 'export const deadlyAlphaFixed = 11\n')
    appendDirtyQueuePaths(dir, [files.a])
    await runCycles(dir, 2)
    expect(symbolCount(dir, 'deadlyAlphaFixed')).toBe(1)
    expect(readSetAside(dir)).toEqual({})
  })

  it('writes a record naming the file while it is indexed and clears it when the batch ends', () => {
    const { dir, files } = project()
    const seen: string[] = []
    processDirtyBatch([files.b, files.c], () => {
      const record = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'in-flight.json'), 'utf8')) as { path: string; pid: number }
      expect(record.pid).toBe(process.pid)
      seen.push(record.path)
      return true
    }, () => undefined, dir, () => undefined)
    expect(seen).toEqual([files.b, files.c])
    expect(fs.existsSync(path.join(dir, 'queue', 'in-flight.json'))).toBe(false)
  })

  it('sets nothing aside when the daemon stops in an orderly way in the middle of the queue', async () => {
    const { dir, files } = project()
    appendDirtyQueuePaths(dir, [files.a, files.b, files.c])
    await runCycles(dir, 0)
    expect(fs.existsSync(path.join(dir, 'queue', 'in-flight.json')), 'an orderly end leaves no record').toBe(false)
    await runCycles(dir, 2)
    expect(readSetAside(dir)).toEqual({})
    expect(symbolCount(dir, 'deadlyAlpha')).toBe(1)
  })

  it('leaves a record whose daemon is still alive alone', async () => {
    const { dir, files } = project()
    fs.writeFileSync(path.join(dir, 'queue', 'in-flight.json'), JSON.stringify({ pid: process.ppid, path: files.a, sha: 'x' }))
    appendDirtyQueuePaths(dir, [files.b])
    await runCycles(dir, 2)
    expect(readSetAside(dir)).toEqual({})
  })
})
