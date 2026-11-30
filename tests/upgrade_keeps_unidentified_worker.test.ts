// Provenance: HAND-DERIVED. Planted table rows; shapes from src/resident_process.ts and the bridge spawn.
/** `upgrade` ends no process it cannot prove is this install's: the worker its pid file names, and a claimed one with no id. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as DoctorProcessModule from '../src/cli_doctor_process.js'
import { performUpgrade } from '../src/cli_upgrade.js'
import { dataDir } from '../src/constants.js'
import type * as ResidentProcessModule from '../src/resident_process.js'
import { describeRetirement, retireStrayResidents, UPGRADE_RESIDENT_KINDS } from '../src/stray_residents.js'
import type * as WorkerLifecycleModule from '../src/worker_lifecycle.js'
import { daemonEntryScript } from '../src/worker_lifecycle.js'
import { DENIED_WORKER_PID, plantDeniedWorker } from './helpers/denied_worker.js'

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const CLAIMED_PID = 4_200_050

const fixture = vi.hoisted(() => ({
  rows: [] as DoctorProcessModule.ProcessInfo[],
  line: '',
  start: 'T1',
  leftRunning: null as number | null,
  terminate: vi.fn((_pid: number, _tree: boolean) => true),
}))

vi.mock('../src/cli_doctor_process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DoctorProcessModule>()),
  readAllProcesses: () => fixture.rows,
}))
vi.mock('../src/resident_process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ResidentProcessModule>()),
  queryProcessCommandLine: () => ({ status: 'found', commandLine: fixture.line }),
  queryProcessStartTime: () => fixture.start,
  sweepInstallId: () => ({ installId: ID, notice: null }),
  terminateProcessTree: fixture.terminate,
}))

// The stop reports fixture.leftRunning as left running, as after a denied stop; only the retire sweep may then act.
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkerLifecycleModule>()),
  stopWorkerDetailed: () => ({ stopped: false, leftRunning: fixture.leftRunning }),
}))

let undo: (() => void) | null = null

afterEach(() => {
  undo?.()
  undo = null
  fixture.rows = []
  fixture.leftRunning = null
  fixture.terminate.mockClear()
  vi.restoreAllMocks()
})

// Each row leaves one protection in performUpgrade active: the skip list (the worker the stop left running) or the pid file's worker.
describe('performUpgrade when the stop of a worker was denied', () => {
  const plantLine = (): void => {
    fixture.line = `node ${daemonEntryScript()} --worker-daemon --install-id ${ID}`
    fixture.rows = [{ processId: DENIED_WORKER_PID, parentProcessId: 1, name: 'node', commandLine: fixture.line, startTime: fixture.start }]
  }
  const upgrade = () => performUpgrade(async () => undefined, { file: process.execPath, prefix: ['-e', 'process.exit(0)', '--'] })

  it('keeps the worker the stop left running, with no pid file naming it', async () => {
    fixture.leftRunning = DENIED_WORKER_PID
    plantLine()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const result = await upgrade()
    expect(fixture.terminate.mock.calls.map(([pid]) => pid), 'the upgrade ended the worker the stop left running').not.toContain(DENIED_WORKER_PID)
    expect(result, 'the install did not go on').toEqual({ ok: true })
  }, 30_000)

  it('keeps the worker its pid file names, though the stop reported nothing left running', async () => {
    fixture.leftRunning = null
    plantLine()
    undo = plantDeniedWorker(dataDir())
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const result = await upgrade()
    expect(fixture.terminate.mock.calls.map(([pid]) => pid), 'the upgrade ended the worker the pid file names').not.toContain(DENIED_WORKER_PID)
    expect(result, 'the install did not go on').toEqual({ ok: true })
  }, 30_000)
})

describe('retirement of a worker claimed by the Copilot bridge', () => {
  it('describes it as claimed, never as started before install ids, and never signals it', async () => {
    fixture.rows = [{ processId: CLAIMED_PID, parentProcessId: 1, name: 'node', commandLine: `node ${daemonEntryScript()} --worker-daemon --claim-worker`, startTime: fixture.start }]
    const report = await retireStrayResidents({ kinds: UPGRADE_RESIDENT_KINDS, skip: [], installId: ID })
    const note = describeRetirement(report) ?? ''
    expect(note, 'the claimed worker was described as predating install ids').not.toContain('started before install ids')
    expect(note, 'the claimed worker was not named as claimed by the bridge').toContain('--claim-worker')
    expect(fixture.terminate, 'a claimed worker with no install id was signalled').not.toHaveBeenCalled()
  })
})
