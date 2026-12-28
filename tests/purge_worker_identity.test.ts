// Provenance: FORMAT-DERIVED. The three query answers are the CommandLineQuery shapes src/resident_process.ts declares, and the worker's command line is the one tests/helpers/worker_identity.ts builds from the argv startDetachedWorker spawns.
/** `uninstall --purge` while the worker pid file names a process whose identity cannot be settled: the purge refuses, as `worker stop` does, and deletes nothing. A pid that is gone, or that now runs another program, does not block it. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runPurge } from '../src/cli_install.js'
import { dataDir } from '../src/constants.js'
import * as ResidentProcess from '../src/resident_process.js'
import type * as WorkerLifecycle from '../src/worker_lifecycle.js'
import { workerPidPath } from '../src/worker_lifecycle.js'
import { STAND_IN_LAUNCHER, workerCommandLine } from './helpers/worker_identity.js'
import { spyOnWrite } from './setup/spy-stdio.js'

const probe = vi.hoisted(() => ({ alive: true, answer: { status: 'gone' } as ResidentProcess.CommandLineQuery }))

vi.mock('../src/resident_process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ResidentProcess>()
  return { ...actual, queryProcessCommandLine: () => probe.answer }
})

// The stop itself is replaced: the real one runs taskkill or signals a pid. What this file pins is that runPurge asks for it first and judges the outcome by the same liveness check as before.
const stopper = vi.hoisted(() => ({ calls: 0, onStop: (): void => undefined }))

vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkerLifecycle>()
  return {
    ...actual,
    stopWorkerAndStraysDetailed: async () => {
      stopper.calls += 1
      stopper.onStop()
      return { stopped: true, leftRunning: null, residents: { survivors: [] } }
    },
  }
})

const ENV_KEYS =['TOKEN_GOAT_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA'] as const
const WORKER_PID = 424242

let root: string
let saved: Record<string, string | undefined>
let stderr: string[]

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-identity-'))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'home')
  process.env['XDG_DATA_HOME'] = path.join(root, 'share')
  process.env['LOCALAPPDATA'] = path.join(root, 'share')
  const constants = await import('../src/constants.js')
  constants._resetDataDirCacheForTesting()
  probe.alive = true
  probe.answer = { status: 'gone' }
  stopper.calls = 0
  stopper.onStop = (): void => undefined
  // Stubbed before the first call: only the existence probe of WORKER_PID answers, and every other signal is refused.
  vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    if (pid === WORKER_PID && signal === 0 && probe.alive) return true
    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
  })
  stderr = []
  spyOnWrite(process.stderr, stderr)
  // A pid file with no heartbeat: the process is alive, but nothing proves a worker is running in it.
  fs.mkdirSync(dataDir(), { recursive: true })
  // global.db is a proof file: a purge deletes no known name from this root without one.
  fs.writeFileSync(path.join(dataDir(), 'global.db'), 'proof\n')
  fs.writeFileSync(workerPidPath(dataDir()), `${WORKER_PID}\n`)
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  const constants = await import('../src/constants.js')
  constants._resetDataDirCacheForTesting()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('uninstall --purge while the worker pid cannot be identified', () => {
  it('refuses when the system hides the process command line: unknown is not dead', async () => {
    probe.answer = { status: 'found', commandLine: '' }
    expect(await runPurge()).toBe(1)
    expect(fs.existsSync(workerPidPath(dataDir()))).toBe(true)
  })

  it('refuses when the command line query fails', async () => {
    probe.answer = { status: 'failed' }
    expect(await runPurge()).toBe(1)
    expect(fs.existsSync(workerPidPath(dataDir()))).toBe(true)
  })

  it("refuses when the pid is this install's worker, alive without a fresh heartbeat", async () => {
    ResidentProcess.ensureInstallId(dataDir())
    probe.answer = { status: 'found', commandLine: workerCommandLine(STAND_IN_LAUNCHER, dataDir()) }
    expect(await runPurge()).toBe(1)
    expect(fs.existsSync(workerPidPath(dataDir()))).toBe(true)
    expect(stderr.join('')).toContain('worker stop')
  })
})

describe('uninstall --purge stops this install worker first', () => {
  it('purges when the stop ends the worker, and removes the pid file with it', async () => {
    ResidentProcess.ensureInstallId(dataDir())
    probe.answer = { status: 'found', commandLine: workerCommandLine(STAND_IN_LAUNCHER, dataDir()) }
    stopper.onStop = (): void => {
      probe.alive = false
      fs.rmSync(workerPidPath(dataDir()), { force: true })
    }
    expect(await runPurge()).toBe(0)
    expect(stopper.calls).toBe(1)
  })

  it('still refuses, naming `worker stop`, when the worker stays alive after the stop', async () => {
    ResidentProcess.ensureInstallId(dataDir())
    probe.answer = { status: 'found', commandLine: workerCommandLine(STAND_IN_LAUNCHER, dataDir()) }
    expect(await runPurge()).toBe(1)
    expect(stopper.calls).toBe(1)
    expect(stderr.join('')).toContain('worker stop')
  })
})

describe('uninstall --purge when the pid names no worker of this install', () => {
  it('proceeds when the pid is gone', async () => {
    probe.alive = false
    probe.answer = { status: 'gone' }
    expect(await runPurge()).toBe(0)
    expect(fs.existsSync(workerPidPath(dataDir()))).toBe(false)
  })

  it('proceeds when the pid now belongs to another program', async () => {
    probe.answer = { status: 'found', commandLine: 'node C:/other/app.js' }
    expect(await runPurge()).toBe(0)
    expect(fs.existsSync(workerPidPath(dataDir()))).toBe(false)
  })
})
