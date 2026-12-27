// HAND-DERIVED: a stop that confirmed the end of a daemon clears that daemon's in-flight record, so the next daemon counts no strike; a crash without a stop still counts one. Command lines use installIdArgs (stop_exact_install_id.test.ts).
import type { ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ResidentProcessModule from '../src/resident_process.js'
import { ensureInstallId, installIdArgs } from '../src/resident_process.js'
import { spawnOwnedDecoy } from './helpers/owner_tied_decoy.js'

vi.mock('../src/resident_process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ResidentProcessModule>()
  return { ...actual, isResidentOfInstall: (cmd: string) => cmd.includes('--worker-daemon') }
})

const { claimWorkerPidFile, displacedWorkerPath, readSetAside, recoverInFlight, retireDisplacedWorker, stopWorkerAndStraysDetailed, stopWorkerDetailed } = await import('../src/worker_lifecycle.js')

const ENTRY = 'C:/fake/install/token-goat.mjs'
const DEAD_PID = 999_999
let dir = ''
const decoys: ChildProcess[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stop-inflight-'))
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
})

afterEach(() => {
  for (const child of decoys.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function startDecoy(): number {
  const child = spawnOwnedDecoy(['--worker-daemon', ...installIdArgs(dir)])
  decoys.push(child)
  return child.pid!
}

function exited(pid: number): Promise<void> {
  const child = decoys.find((c) => c.pid === pid)!
  return child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once('exit', () => resolve())) : Promise.resolve()
}

function inFlightPath(): string {
  return path.join(dir, 'queue', 'in-flight.json')
}

function leaveRecord(pid: number, file = 'C:/proj/big.ts'): void {
  fs.writeFileSync(inFlightPath(), JSON.stringify({ pid, path: file, sha: 'abc' }))
}

function strikesFor(file = 'C:/proj/big.ts'): number {
  return readSetAside(dir)[file]?.strikes ?? 0
}

describe('a stop on request leaves no strike', () => {
  it('counts one strike for a daemon that died inside a file with no stop', () => {
    leaveRecord(DEAD_PID)
    recoverInFlight(dir)
    expect(strikesFor()).toBe(1)
  })

  it('counts no strike once stopWorkerDetailed confirmed the end of the daemon the record names', async () => {
    ensureInstallId(dir)
    const pid = startDecoy()
    expect(claimWorkerPidFile(dir, pid)).toBe(true)
    leaveRecord(pid)
    const result = stopWorkerDetailed(dir, undefined, { entryScript: ENTRY })
    expect(result.stopped).toBe(true)
    await exited(pid)
    recoverInFlight(dir)
    expect(strikesFor()).toBe(0)
    expect(fs.existsSync(inFlightPath())).toBe(false)
  }, 60_000)

  it('leaves a record that names another pid alone after a stop', async () => {
    ensureInstallId(dir)
    const pid = startDecoy()
    expect(claimWorkerPidFile(dir, pid)).toBe(true)
    leaveRecord(DEAD_PID)
    stopWorkerDetailed(dir, undefined, { entryScript: ENTRY })
    await exited(pid)
    recoverInFlight(dir)
    expect(strikesFor()).toBe(1)
  }, 60_000)

  it('counts no strike for a stray that stopWorkerAndStraysDetailed ended', async () => {
    ensureInstallId(dir)
    leaveRecord(DEAD_PID)
    await stopWorkerAndStraysDetailed(dir, undefined, { retireStrays: async () => ({ retired: [DEAD_PID], survivors: [] }) })
    recoverInFlight(dir)
    expect(strikesFor()).toBe(0)
  })

  it('keeps the record of a stray the stop could not end', async () => {
    ensureInstallId(dir)
    leaveRecord(DEAD_PID)
    await stopWorkerAndStraysDetailed(dir, undefined, { retireStrays: async () => ({ retired: [], survivors: [DEAD_PID] }) })
    recoverInFlight(dir)
    expect(strikesFor()).toBe(1)
  })

  it('counts no strike for a displaced worker that retireDisplacedWorker ended', async () => {
    ensureInstallId(dir)
    const holder = startDecoy()
    leaveRecord(holder)
    fs.writeFileSync(displacedWorkerPath(dir), `${holder} ${Date.now()} ${dir}\n`)
    fs.writeFileSync(path.join(dir, 'queue', 'drain-heartbeat'), '1\n')
    retireDisplacedWorker(dir)
    await exited(holder)
    recoverInFlight(dir)
    expect(strikesFor()).toBe(0)
  }, 60_000)
})
