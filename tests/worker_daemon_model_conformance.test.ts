/** Checks each rule of tests/model/worker_daemon_model.ts against the real function it is read from, run against a scratch data directory. HAND-DERIVED from src/worker_lifecycle.ts (ensureWorkerAlive, claimWorkerPidFile, reclaimStalePidFile, retireDisplacedWorker, isWorkerRunning, writeDrainHeartbeat) and src/worker.ts (resolveIdleExitMs, runWorkerLoop): each expectation is read off a branch of those symbols, none captured from a run. In-process fakes only: no daemon is started, and no pid this file did not start is ever signalled. A spawn is diverted by TG_SESSION_START_DEFER_WORKER, which turns the spawn branch of ensureWorkerAlive into a wake marker on stderr. */
import { spawnSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { closeDb } from '../src/db.js'
import { withFileLock } from '../src/util.js'
import { resolveIdleExitMs, runWorkerLoop } from '../src/worker.js'
import {
  WORKER_STARTUP_GRACE_MS,
  WorkerAlreadyRunningError,
  claimWorkerPidFile,
  currentDaemonStamp,
  displacedWorkerPath,
  drainHeartbeatPathFor,
  isWorkerRunning,
  readDisplacedPids,
  retireDisplacedWorker,
  startDetachedWorker,
  workerPidPath,
  workerStampPath,
  writeDrainHeartbeat,
} from '../src/worker_lifecycle.js'
import { spawnOwnedDecoy } from './helpers/owner_tied_decoy.js'
import { RULE_IDS, RULE_SOURCES, type RuleId } from './model/worker_daemon_model.js'

const WAKE_MARKER = '\x1eTG_WORKER_WAKE_V1\x1e\n'
const NOW = 1_900_000_000_000
const CLAIMANT = 424_242

const dirs: string[] = []
const decoys: ChildProcess[] = []

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-daemon-model-'))
  dirs.push(dir)
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  return dir
}

/** A pid this test started and reaped, so it names no live process. */
function deadPid(): number {
  const done = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  return done.pid as number
}

function writePid(dir: string, pid: number): void {
  fs.writeFileSync(workerPidPath(dir), `${pid}\n`)
}

function ageFile(file: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs)
  fs.utimesSync(file, at, at)
}

function pidOnDisk(dir: string): string {
  return fs.readFileSync(workerPidPath(dir), 'utf8').trim()
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const child of decoys.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      // best-effort: a Windows handle may still hold the directory
    }
  }
})

/** Every rule of the model: a case below, or the reason it has none here. A rule missing from this table fails the coverage test. */
const COVERAGE: Record<RuleId, string> = {
  'hook.check-live': 'case: ensureWorkerAlive gives up on a fresh heartbeat and asks for a worker otherwise',
  'hook.upgrade-stop': 'reason: the branch ends a live process through stopWorker and a process-list query, so a run here would signal a real pid; tests/worker.test.ts drives it with a decoy',
  'hook.spawn': 'reason: startDetachedWorker starts a real detached daemon; tests/worker.test.ts drives it and reaps it',
  'hook.claim-create': 'case: one exclusive create wins and the second claimant loses',
  'hook.claim-refuse-live': 'case: a heartbeat lease and a grace lease each refuse the claim',
  'hook.reclaim-lock': 'case: a claim that finds the reclaim lock held loses without waiting',
  'hook.reclaim-replace': 'case: a dead or unproven owner is replaced and a live displaced pid is noted',
  'worker.heartbeat': 'case: the first heartbeat turns a grace-only worker into a running one',
  'worker.first-own-retire': 'case: the note is consumed, a stranger is left alone',
  'worker.slot-lost-exit': 'reason: a loop that meets another pid in its slot is driven by tests/worker_lease_states.test.ts (the retire closures)',
  'worker.idle-exit': 'case: the idle period resolver and a real loop that leaves on its own',
  'worker.exit-releases-pid': 'reason: the process exit handler lives in runDetachedWorkerDaemon and runs only in a real daemon process',
  'env.age': 'reason: environment step, the passage of time; its edge is pinned by tests/worker_lease_states.test.ts (the startup grace edge)',
  'env.idle-elapse': 'reason: environment step, the passage of time with an empty queue; resolved by the idle period case',
  'env.crash': 'reason: environment step, a process killed without its exit handler; the dead-owner rows stand for it',
  'env.upgrade': 'reason: environment step, a bundle replaced on disk; currentDaemonStamp is read by the check-live case',
}

describe('conformance: the model rules and the code they are read from', () => {
  it('every model rule has a case or a stated reason, and names the code it is read from', () => {
    expect(Object.keys(COVERAGE).sort(), 'rules in the coverage table').toEqual([...RULE_IDS].sort())
    for (const id of RULE_IDS) {
      expect(RULE_SOURCES[id], `${id} names its source symbol`).toMatch(/^src\/[a-z_]+\.ts::\w+$/)
      expect(COVERAGE[id], `${id} states a case or a reason`).toMatch(/^(case|reason): \S/)
    }
  })

  describe('hook.check-live', () => {
    async function ensureWith(dir: string): Promise<{ wakes: number }> {
      vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '0')
      vi.stubEnv('TG_SESSION_START_DEFER_WORKER', '1')
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      // A fresh module per call: the wake request is a one-shot latch in module state.
      vi.resetModules()
      const fresh = await import('../src/worker_lifecycle.js')
      fresh.ensureWorkerAlive(dir)
      return { wakes: stderr.mock.calls.filter((c) => c[0] === WAKE_MARKER).length }
    }

    it('a live owner with a fresh heartbeat on the current bundle: the hook gives up and asks for no worker', async () => {
      const dir = scratch()
      writePid(dir, process.pid)
      writeDrainHeartbeat(dir, true)
      fs.writeFileSync(workerStampPath(dir), currentDaemonStamp())

      const { wakes } = await ensureWith(dir)

      expect(wakes, 'a worker with a fresh heartbeat on the current bundle must not be replaced').toBe(0)
      expect(pidOnDisk(dir), 'the pid file must be left alone').toBe(String(process.pid))
    })

    it('a pid file naming a dead process: the hook asks for a worker', async () => {
      const dir = scratch()
      writePid(dir, deadPid())

      const { wakes } = await ensureWith(dir)

      expect(wakes, 'a dead owner must lead to a start').toBe(1)
    })

    it('a live owner inside its startup grace, no heartbeat yet: the hook still goes on to a start, where the claim refuses', async () => {
      const dir = scratch()
      writePid(dir, process.pid)

      const { wakes } = await ensureWith(dir)

      expect(wakes, 'the check counts only a heartbeat, so a grace-only owner leads to a start attempt').toBe(1)
      expect(claimWorkerPidFile(dir, CLAIMANT), 'the claim behind that start must refuse a grace lease').toBe(false)
    })
  })

  describe('hook.claim-create', () => {
    it('two claimants over one empty slot: one wins, the other is refused and the winner stays named', () => {
      const dir = scratch()

      expect(claimWorkerPidFile(dir, process.pid), 'first claim of an empty slot').toBe(true)
      expect(claimWorkerPidFile(dir, CLAIMANT), 'second claim of a slot held by a live owner').toBe(false)
      expect(pidOnDisk(dir), 'the slot names the first claimant').toBe(String(process.pid))
      expect(() => startDetachedWorker({ dataDir: dir }), 'the refusal startDetachedWorker raises for that second claim').toThrow(WorkerAlreadyRunningError)
    })
  })

  describe('hook.claim-refuse-live', () => {
    it.each([
      {
        lease: 'heartbeat',
        setup: (dir: string) => {
          writePid(dir, process.pid)
          ageFile(workerPidPath(dir), WORKER_STARTUP_GRACE_MS * 2)
          writeDrainHeartbeat(dir, true)
        },
      },
      { lease: 'grace', setup: (dir: string) => writePid(dir, process.pid) },
    ])('a $lease lease refuses the claim and keeps the owner named', ({ lease, setup }) => {
      const dir = scratch()
      setup(dir)

      expect(claimWorkerPidFile(dir, CLAIMANT), `a ${lease} lease must refuse the claim`).toBe(false)
      expect(pidOnDisk(dir), `a ${lease} lease keeps its owner in the slot`).toBe(String(process.pid))
      expect(readDisplacedPids(dir), `a refused claim leaves no note`).toEqual([])
    })
  })

  describe('hook.reclaim-lock', () => {
    it('a claim over a dead owner that finds the reclaim lock held loses at once, and the file is untouched', () => {
      const dir = scratch()
      const owner = deadPid()
      writePid(dir, owner)

      const outcome = withFileLock(`${workerPidPath(dir)}.reclaim`, () => claimWorkerPidFile(dir, CLAIMANT))

      expect(outcome, 'the claim made while the lock was held').toBe(false)
      expect(pidOnDisk(dir), 'the dead owner stays in the slot').toBe(String(owner))
      // Positive control: the same claim without the lock held replaces the dead owner.
      expect(claimWorkerPidFile(dir, CLAIMANT), 'the claim once the lock is free').toBe(true)
      expect(pidOnDisk(dir), 'the claimant now holds the slot').toBe(String(CLAIMANT))
    })
  })

  describe('hook.reclaim-replace', () => {
    it('a dead owner is replaced and no note is left for it', () => {
      const dir = scratch()
      writePid(dir, deadPid())

      expect(claimWorkerPidFile(dir, CLAIMANT), 'claim over a dead owner').toBe(true)
      expect(pidOnDisk(dir), 'the claimant holds the slot').toBe(String(CLAIMANT))
      expect(fs.existsSync(displacedWorkerPath(dir)), 'a dead owner needs no retirement').toBe(false)
    })

    it('a live owner with no lease is replaced and named in the note for the new daemon to retire', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      const dir = scratch()
      writePid(dir, process.pid)
      const old = new Date(NOW - WORKER_STARTUP_GRACE_MS * 2)
      fs.utimesSync(workerPidPath(dir), old, old)

      expect(claimWorkerPidFile(dir, CLAIMANT), 'claim over a live owner past its grace with no heartbeat').toBe(true)
      expect(pidOnDisk(dir), 'the claimant holds the slot').toBe(String(CLAIMANT))
      expect(readDisplacedPids(dir, NOW), 'the note names the displaced live owner').toEqual([process.pid])
    })
  })

  describe('worker.heartbeat', () => {
    it('a live pid file with no heartbeat is not a running worker, and the first heartbeat makes it one', () => {
      const dir = scratch()
      writePid(dir, process.pid)

      expect(isWorkerRunning(dir), 'before the first heartbeat').toBe(false)
      writeDrainHeartbeat(dir, true)
      expect(fs.existsSync(drainHeartbeatPathFor(dir)), 'the heartbeat file is written').toBe(true)
      expect(isWorkerRunning(dir), 'after the first heartbeat').toBe(true)
    })
  })

  describe('worker.first-own-retire', () => {
    it.each([
      { holder: 'a process that is not this install', command: 'node unrelated.js' },
      { holder: 'a process whose command line is gone', command: null },
    ])('the note is consumed and $holder is left running', ({ command }) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      const dir = scratch()
      const holder = spawnOwnedDecoy([])
      decoys.push(holder)
      fs.writeFileSync(displacedWorkerPath(dir), `${holder.pid} ${NOW} ${dir}\n`)
      const reads: number[] = []

      retireDisplacedWorker(dir, {
        readCommandLine: (pid) => {
          reads.push(pid)
          return command
        },
      })

      expect(fs.existsSync(displacedWorkerPath(dir)), 'the note is removed once read').toBe(false)
      expect(reads, 'the holder named by the note was looked at').toEqual([holder.pid])
      expect(holder.exitCode === null && holder.signalCode === null, 'the holder is still running').toBe(true)
    })
  })

  describe('worker.idle-exit', () => {
    it.each([
      { env: undefined, ms: 1_800_000, state: 'unset: thirty minutes' },
      { env: '45000', ms: 45_000, state: 'a positive integer is honoured' },
      { env: '0', ms: 1_800_000, state: 'zero is ignored' },
      { env: '-5', ms: 1_800_000, state: 'a negative number is ignored' },
      { env: 'soon', ms: 1_800_000, state: 'text is ignored' },
      { env: '', ms: 1_800_000, state: 'empty is ignored' },
    ])('TG_WORKER_IDLE_EXIT_MS $state', ({ env, ms }) => {
      vi.stubEnv('TG_WORKER_IDLE_EXIT_MS', env)

      expect(resolveIdleExitMs(), `idle period for TG_WORKER_IDLE_EXIT_MS=${String(env)}`).toBe(ms)
    })

    it('a loop with an empty queue and a short idle period returns on its own, before its own stop cap', async () => {
      const dir = scratch()
      const STOP_CAP = 400
      let asked = 0

      await runWorkerLoop(dir, 5, () => ++asked > STOP_CAP, { pidFileGraceMs: 600_000, idleExitMs: 1 })

      expect(asked, 'the loop must leave through its idle exit and not run into the stop cap').toBeLessThanOrEqual(STOP_CAP)
    })
  })
})
