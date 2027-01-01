import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as ChildProcess from 'node:child_process'

import Database, { type SqliteDatabase } from '../src/sqlite_driver.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Preflight from '../src/embed_preflight.js'
import type * as Embeddings from '../src/embeddings.js'
import { CpuSaturationGuard, type CpuClock, LockStormBreaker } from '../src/duty_cycle.js'
import { closeDb, getDb, MAX_TRANSIENT_RETRIES } from '../src/db.js'
import { appendDirtyQueuePaths, readPendingDirtyPathsStrict } from '../src/dirty_queue.js'
import { fingerprintFile } from '../src/fingerprint.js'
import { canonicalizeIndexPath } from '../src/parser.js'
import { drainOnce, makeIndexer, maybeSpawnRssSuccessor, processDirtyBatch, runWorkerLoop, type WorkerRetirePolicy } from '../src/worker.js'
import { ensureWorkerAlive, MAX_WORKER_STATE_BYTES, readWorkerCooldown, readWorkerRssHandoffState, workerCooldownPath, workerPidPath, writeWorkerCooldown } from '../src/worker_lifecycle.js'
import { removeTree } from './helpers/remove_tree.js'

const controls = vi.hoisted(() => ({
  embeddingsAvailable: true,
  modelHeld: true,
  spawn: vi.fn(),
}))

vi.mock('../src/embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Embeddings>()
  return { ...actual, embeddingsDepsAvailable: () => controls.embeddingsAvailable }
})

vi.mock('../src/embed_preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Preflight>()
  return { ...actual, modelDownloadHeld: () => controls.modelHeld }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => controls.spawn(...args) }
})

const dirs: string[] = []
const lockHandles: SqliteDatabase[] = []
let savedEmbeddingEnv: string | undefined

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-runaway-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const handle of lockHandles.splice(0)) {
    if (handle.inTransaction) handle.exec('ROLLBACK')
    handle.close()
  }
  for (const dir of dirs.splice(0)) {
    closeDb(path.join(dir, 'global.db'))
    removeTree(dir)
  }
  if (savedEmbeddingEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = savedEmbeddingEnv
  vi.restoreAllMocks()
})

beforeEach(() => {
  savedEmbeddingEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  controls.embeddingsAvailable = true
  controls.modelHeld = true
  controls.spawn.mockReset()
})

function retirePolicy(overrides: Partial<WorkerRetirePolicy> = {}): WorkerRetirePolicy {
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
    ...overrides,
  }
}

function queueFiles(dir: string, count: number): string[] {
  fs.mkdirSync(path.join(dir, '.git'))
  const paths = Array.from({ length: count }, (_, index) => {
    const file = path.join(dir, `item-${index}.ts`)
    fs.writeFileSync(file, `export const item${index} = ${index}\n`)
    return file
  })
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  appendDirtyQueuePaths(dir, paths)
  return paths
}

function retryRows(dir: string): number {
  const row = getDb(path.join(dir, 'global.db')).prepare('SELECT COUNT(*) AS n FROM index_retries').get() as { n: number }
  return row.n
}

function retryCounts(dir: string): Array<{ path: string; retry_count: number }> {
  return getDb(path.join(dir, 'global.db')).prepare('SELECT path, retry_count FROM index_retries').all() as Array<{ path: string; retry_count: number }>
}

describe('worker runaway guard primitives', () => {
  it('backs off exponentially and resets the lock streak after progress', () => {
    const breaker = new LockStormBreaker({ consecutiveLockFailureThreshold: 2, maxAbortedCycles: 3 })
    const lockError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })

    expect(breaker.recordLockFailure(lockError), 'first lock failure stays below the abort threshold').toBeUndefined()
    const first = breaker.recordLockFailure(lockError)
    expect(first?.action, 'second consecutive lock failure aborts this batch').toBe('abort-batch')
    expect(breaker.recordAbortedCycle(), 'first aborted cycle is below the persistent-lock retirement limit').toBeUndefined()
    expect(breaker.recordLockFailure(lockError), 'lock streak starts fresh after an aborted cycle').toBeUndefined()
    const doubled = breaker.recordLockFailure(lockError)
    expect(doubled?.action, 'second lock in the new batch aborts').toBe('abort-batch')
    expect(doubled?.backoffMs, 'the second aborted cycle doubles the backoff').toBe((first?.backoffMs ?? 0) * 2)
    breaker.recordProgress()
    expect(breaker.recordLockFailure(lockError), 'progress resets the abort-cycle backoff').toBeUndefined()
    const afterProgress = breaker.recordLockFailure(lockError)
    expect(afterProgress?.action, 'post-progress lock streak aborts after its threshold').toBe('abort-batch')
    expect(afterProgress?.backoffMs, 'progress resets exponential backoff to its base').toBe(first?.backoffMs)
  })

  it('yields and retires on a deterministic sustained-CPU clock', () => {
    const now = { wall: 0, cpu: 0 }
    const clock: CpuClock = { wallMs: () => now.wall, cpuMs: () => now.cpu }
    const guard = new CpuSaturationGuard(clock, {
      TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT: '80',
      TG_WORKER_CPU_SATURATION_WINDOW_MS: '10',
      TG_WORKER_CPU_RETIRE_AFTER_MS: '20',
      TG_WORKER_CPU_MAX_SLEEP_MS: '7',
    })

    now.wall = 10
    now.cpu = 10
    expect(guard.sample(), 'sustained CPU above threshold yields rather than polling normally').toEqual({
      action: 'yield',
      sleepMs: 7,
      coreEquivalents: 1,
    })
    now.wall = 30
    now.cpu = 30
    expect(guard.sample().action, 'sustained saturation beyond the configured limit retires').toBe('retire')
  })
})

describe('mid-batch CPU saturation guard', () => {
  it('durably hands back the unvisited batch without charging retries', () => {
    const dir = scratch()
    fs.mkdirSync(path.join(dir, '.git'))
    const paths = Array.from({ length: 60 }, (_, index) => {
      const file = path.join(dir, `item-${index}.ts`)
      fs.writeFileSync(file, `export const item${index} = ${index}\n`)
      return file
    })
    const now = { wall: 0, cpu: 0 }
    const guard = new CpuSaturationGuard({ wallMs: () => now.wall, cpuMs: () => now.cpu }, {
      TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT: '80',
      TG_WORKER_CPU_SATURATION_WINDOW_MS: '10',
      TG_WORKER_CPU_RETIRE_AFTER_MS: '20',
      TG_WORKER_CPU_MAX_SLEEP_MS: '7',
    })
    const indexed: string[] = []
    let sample: ReturnType<CpuSaturationGuard['sample']> | undefined

    processDirtyBatch(paths, (absPath) => {
      indexed.push(absPath)
      now.wall += 1
      now.cpu += 1
    }, undefined, dir, undefined, undefined, guard, (result) => { sample = result })

    expect(sample?.action, 'the guard samples at the same in-batch cadence as the RSS probe').toBe('yield')
    expect(indexed).toEqual(paths.slice(0, 25))
    expect(new Set(readPendingDirtyPathsStrict(dir))).toEqual(new Set(paths.slice(25)))
    expect(retryRows(dir), 'handed-back paths are not charged as failed retries').toBe(0)
  })

  it('lets the worker sleep immediately after handing back a saturated batch', async () => {
    const dir = scratch()
    const paths = queueFiles(dir, 60)
    const sample = { action: 'yield' as const, sleepMs: 7, coreEquivalents: 1 }
    vi.spyOn(CpuSaturationGuard.prototype, 'sample').mockReturnValue(sample)
    const sleepDelays: number[] = []
    const nativeSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof delay === 'number') sleepDelays.push(delay)
      return nativeSetTimeout(handler, delay, ...args)
    }) as typeof setTimeout)
    let stopChecks = 0

    await runWorkerLoop(dir, 17, () => ++stopChecks > 1, retirePolicy())

    expect(new Set(readPendingDirtyPathsStrict(dir))).toEqual(new Set(paths.slice(25)))
    expect(sleepDelays, 'the batch yield uses its bounded rest instead of starting another drain').toContain(7)
    expect(retryRows(dir)).toBe(0)
  })
})

describe('worker cooldown gate', () => {
  it('suppresses spawning during an active cooldown and resumes after expiry or removal', () => {
    const activeDir = scratch()
    const expiredDir = scratch()
    const clearedDir = scratch()
    const saved = {
      spawn: process.env['TOKEN_GOAT_NO_WORKER_SPAWN'],
      defer: process.env['TG_SESSION_START_DEFER_WORKER'],
    }
    process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'
    delete process.env['TG_SESSION_START_DEFER_WORKER']
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    Object.defineProperty(child, 'pid', { value: 424242 })
    controls.spawn.mockReturnValue(child)

    try {
      const now = Date.now()
      writeWorkerCooldown(activeDir, 'cpu-saturation', 60_000, now)
      writeWorkerCooldown(expiredDir, 'lock-storm', 1, now - 60_000)
      writeWorkerCooldown(clearedDir, 'lock-storm', 60_000, now)

      ensureWorkerAlive(activeDir)
      expect(controls.spawn, 'an active cooldown must not start a child daemon').not.toHaveBeenCalled()
      expect(readWorkerCooldown(activeDir, now), 'active cooldown remains readable').toEqual({
        reason: 'cpu-saturation',
        untilMs: now + 60_000,
      })

      ensureWorkerAlive(expiredDir)
      fs.rmSync(workerCooldownPath(clearedDir))
      ensureWorkerAlive(clearedDir)
      expect(controls.spawn, 'an expired or cleared cooldown starts a fresh child daemon').toHaveBeenCalledTimes(2)
      expect(fs.readFileSync(workerPidPath(expiredDir), 'utf8').trim(), 'the expired cooldown branch claimed its spawned pid').toBe('424242')
      expect(fs.readFileSync(workerPidPath(clearedDir), 'utf8').trim(), 'the cleared cooldown branch claimed its spawned pid').toBe('424242')
    } finally {
      if (saved.spawn === undefined) delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
      else process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = saved.spawn
      if (saved.defer === undefined) delete process.env['TG_SESSION_START_DEFER_WORKER']
      else process.env['TG_SESSION_START_DEFER_WORKER'] = saved.defer
    }
  })
})

describe('a damaged worker cooldown file', () => {
  // HAND-DERIVED: the worker's longest pause is 30 s (LOCK_BACKOFF_MAX_MS in src/duty_cycle.ts, the two 30 s cooldown constants in src/worker.ts); the rows use an age of an hour and of none, far from that edge.
  const HOUR_MS = 3_600_000

  function withSpawnEnabled(run: (dir: string) => void): void {
    const saved = { spawn: process.env['TOKEN_GOAT_NO_WORKER_SPAWN'], defer: process.env['TG_SESSION_START_DEFER_WORKER'] }
    process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'
    delete process.env['TG_SESSION_START_DEFER_WORKER']
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
    Object.defineProperty(child, 'pid', { value: 424242 })
    controls.spawn.mockReturnValue(child)
    try {
      run(scratch())
    } finally {
      if (saved.spawn === undefined) delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
      else process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = saved.spawn
      if (saved.defer === undefined) delete process.env['TG_SESSION_START_DEFER_WORKER']
      else process.env['TG_SESSION_START_DEFER_WORKER'] = saved.defer
    }
  }

  function damage(dir: string, ageMs: number): void {
    fs.writeFileSync(workerCooldownPath(dir), '{"reason": "lock-st')
    const at = new Date(Date.now() - ageMs)
    fs.utimesSync(workerCooldownPath(dir), at, at)
  }

  it('lets a worker start once the file is older than the longest pause, and says so once', () => {
    withSpawnEnabled((dir) => {
      damage(dir, HOUR_MS)
      ensureWorkerAlive(dir)
      expect(controls.spawn, 'a damaged file past the longest pause must not block the worker for good').toHaveBeenCalledTimes(1)
      const log = fs.readFileSync(path.join(dir, 'worker-errors.log'), 'utf8').split('\n').filter((line) => line.includes('worker-cooldown.json'))
      expect(log).toHaveLength(1)
      expect(fs.existsSync(workerCooldownPath(dir)), 'the damaged file is removed so a later hook neither logs it again nor reads it').toBe(false)
    })
  })

  it('starts a worker when the damaged file is dated further ahead than the longest pause', () => {
    withSpawnEnabled((dir) => {
      damage(dir, -HOUR_MS)
      ensureWorkerAlive(dir)
      expect(controls.spawn, 'a date far ahead must not hold the worker back until the clock reaches it').toHaveBeenCalledTimes(1)
      expect(fs.existsSync(workerCooldownPath(dir))).toBe(false)
    })
  })

  it('still pauses while the file is fresh, and when it is dated a little ahead', () => {
    withSpawnEnabled((dir) => {
      damage(dir, 0)
      ensureWorkerAlive(dir)
      damage(dir, -10_000)
      ensureWorkerAlive(dir)
      expect(controls.spawn).not.toHaveBeenCalled()
      expect(fs.existsSync(workerCooldownPath(dir))).toBe(true)
    })
  })

  it('is named by doctor while it pauses the worker', async () => {
    const { checkWorker } = await import('../src/cli_doctor.js')
    const dir = scratch()
    damage(dir, 0)
    const result = checkWorker(dir)
    expect(result.message).toContain('worker-cooldown.json')
    expect(result.message).toContain('damaged')
  })
})

describe('RSS successor spawn recovery', () => {
  it('persists a short recovery cooldown when successor spawning throws', () => {
    const dir = scratch()
    const paths = queueFiles(dir, 1)
    const now = Date.now()
    const spawnSuccessor = vi.fn(() => {
      throw new Error('injected successor spawn failure')
    })

    expect(() => maybeSpawnRssSuccessor(dir, now, spawnSuccessor)).toThrow('injected successor spawn failure')

    expect(readWorkerCooldown(dir, now)).toEqual({
      reason: 'rss-successor-spawn-failed',
      untilMs: now + 5_000,
    })
    expect(readPendingDirtyPathsStrict(dir)).toEqual(paths)
  })
})

describe('bounded worker state reads', () => {
  it('fails closed on oversized cooldown and RSS handoff state', () => {
    const dir = scratch()
    const oversized = ' '.repeat(MAX_WORKER_STATE_BYTES + 1)
    const spawnSuccessor = vi.fn()

    fs.writeFileSync(workerCooldownPath(dir), oversized)
    expect(() => readWorkerCooldown(dir)).toThrow(`worker state file exceeds ${MAX_WORKER_STATE_BYTES} bytes`)
    ensureWorkerAlive(dir)
    expect(controls.spawn, 'an unreadable oversized cooldown must not trigger auto-healing').not.toHaveBeenCalled()

    fs.writeFileSync(path.join(dir, 'worker-rss-handoff.json'), oversized)
    expect(() => readWorkerRssHandoffState(dir)).toThrow(`worker state file exceeds ${MAX_WORKER_STATE_BYTES} bytes`)
    expect(maybeSpawnRssSuccessor(dir, Date.now(), spawnSuccessor)).toBe(false)
    expect(spawnSuccessor).not.toHaveBeenCalled()
  })
})

describe('SQLite lock-storm breaker', () => {
  it('accepts a structured lock result from an injected indexer without exhausting retry allowance', () => {
    const dir = scratch()
    const paths = queueFiles(dir, 3)
    const dbPath = path.join(dir, 'global.db')
    const db = getDb(dbPath)
    db.pragma('busy_timeout = 1')
    const lock = new Database(dbPath)
    lockHandles.push(lock)
    lock.pragma('busy_timeout = 1')
    lock.exec('BEGIN IMMEDIATE')

    const sha = fingerprintFile(paths[0])
    expect(sha, 'the real indexer fixture must have a stable input fingerprint').not.toBeNull()
    const structured = makeIndexer(dbPath)(paths[0], sha as string)
    expect(structured, 'a real SQLite lock is returned as a structured indexer result').toMatchObject({
      error: expect.objectContaining({ code: 'SQLITE_BUSY' }),
    })
    lock.exec('ROLLBACK')

    const injected = vi.fn(() => structured)
    drainOnce(dir, injected)

    expect(injected, 'the drain invokes the injected result for each claimed path').toHaveBeenCalledTimes(paths.length)
    expect(new Set(readPendingDirtyPathsStrict(dir)), 'structured lock results return all failed files to the queue').toEqual(new Set(paths))
    expect(retryCounts(dir).every((row) => row.retry_count < MAX_TRANSIENT_RETRIES), 'lock failures retain retry budget instead of giving up').toBe(true)
  })

  it('aborts persistent real-indexer lock storms, backs off, hands work back, and retires with cooldown', async () => {
    const dir = scratch()
    const paths = queueFiles(dir, 4)
    const dbPath = path.join(dir, 'global.db')
    const db = getDb(dbPath)
    db.pragma('busy_timeout = 1')
    const lock = new Database(dbPath)
    lockHandles.push(lock)
    lock.pragma('busy_timeout = 1')
    lock.exec('BEGIN IMMEDIATE')

    await runWorkerLoop(dir, 1, () => false, retirePolicy({
      lockStormBreakerOptions: { consecutiveLockFailureThreshold: 1, maxAbortedCycles: 1 },
    }))

    expect(new Set(readPendingDirtyPathsStrict(dir)), 'the persistent lock retire leaves every path available for a later worker').toEqual(new Set(paths))
    expect(retryCounts(dir).every((row) => row.retry_count < MAX_TRANSIENT_RETRIES), 'aborted lock batches do not consume the transient retry budget').toBe(true)
    expect(retryCounts(dir).some((row) => row.path.endsWith(path.basename(paths[3]))), 'the path beyond the early-abort threshold was handed back without a retry row').toBe(false)
    expect(readWorkerCooldown(dir)?.reason, 'a persistent lock storm writes a reasoned cooldown').toBe('lock-storm')
    expect(fs.existsSync(workerPidPath(dir)), 'the retiring daemon relinquishes its pid slot').toBe(false)
  })
})

describe('RSS retirement handoff', () => {
  it('hands back only unreached dirty paths without charging retry attempts', async () => {
    const dir = scratch()
    const paths = queueFiles(dir, 3)
    const db = getDb(path.join(dir, 'global.db'))
    const firstFileIndexedProbes: boolean[] = []
    let retirement: { hasRemainingWork: boolean } | undefined
    const loop = runWorkerLoop(dir, 1, () => false, retirePolicy({
      rssRetireBytes: 100,
      memoryRssBytes: () => {
        const firstFileIndexed = db.prepare('SELECT 1 FROM files WHERE path = ?').get(canonicalizeIndexPath(paths[0])) !== undefined
        firstFileIndexedProbes.push(firstFileIndexed)
        return firstFileIndexed ? 200 : 0
      },
      onMemoryRetire: (info) => { retirement = info },
    }))

    await loop

    expect(retirement, `the loop reports its mid-drain retirement state after first-path probes ${firstFileIndexedProbes}`).toEqual({ hasRemainingWork: true })
    expect(new Set(readPendingDirtyPathsStrict(dir)), 'unreached paths return to the live dirty queue').toEqual(new Set(paths.slice(1)))
    expect(retryRows(dir), 'handed-back paths are not charged as failed retries').toBe(0)
  })

  it('stops an idle backlog walk mid-scan and keeps its resume cursor as work', async () => {
    const dir = scratch()
    const db = getDb(path.join(dir, 'global.db'))
    const rows = ['backlog-a.ts', 'backlog-b.ts', 'backlog-c.ts'].map((name) => path.join(os.tmpdir(), `tg-worker-${process.pid}-${name}`))
    const insert = db.prepare('INSERT INTO files (path, sha, embed_sha) VALUES (?, ?, ?)')
    for (const [index, file] of rows.entries()) insert.run(file, `sha-${index}`, `sha-${index}`)
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    controls.modelHeld = false
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
    let rssReads = 0
    let retirement: { hasRemainingWork: boolean } | undefined

    await runWorkerLoop(dir, 1, () => false, retirePolicy({
      rssRetireBytes: 100,
      memoryRssBytes: () => (++rssReads === 2 ? 200 : 0),
      onMemoryRetire: (info) => { retirement = info },
    }))

    expect(rssReads, 'the RSS probe ran inside the row walk and again on the retirement boundary').toBe(2)
    expect(readPendingDirtyPathsStrict(dir), 'fresh temp-path rows are not spuriously requeued').toEqual([])
    expect(retirement, 'the interrupted walk retains a non-null resume cursor as outstanding work').toEqual({ hasRemainingWork: true })
  })
})

describe('CPU saturation retirement integration', () => {
  it('yields between saturated polls and retires with a cooldown after sustained saturation', async () => {
    const dir = scratch()
    fs.mkdirSync(path.join(dir, '.git'))
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const clockState = { wall: 0, cpu: 0 }
    const cpuClock: CpuClock = { wallMs: () => clockState.wall, cpuMs: () => clockState.cpu }
    const envNames = [
      'TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT',
      'TG_WORKER_CPU_SATURATION_WINDOW_MS',
      'TG_WORKER_CPU_RETIRE_AFTER_MS',
      'TG_WORKER_CPU_MAX_SLEEP_MS',
    ] as const
    const oldEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]))
    Object.assign(process.env, {
      TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT: '80',
      TG_WORKER_CPU_SATURATION_WINDOW_MS: '10',
      TG_WORKER_CPU_RETIRE_AFTER_MS: '20',
      TG_WORKER_CPU_MAX_SLEEP_MS: '4',
    })
    const sleepDelays: number[] = []
    const markerPath = path.join(dir, 'worker-healthcheck.marker')
    fs.writeFileSync(markerPath, '')
    const nativeSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (typeof delay === 'number') sleepDelays.push(delay)
      return nativeSetTimeout(handler, delay, ...args)
    }) as typeof setTimeout)

    try {
      await runWorkerLoop(dir, 17, () => {
        clockState.wall += 10
        clockState.cpu += 10
        return false
      }, retirePolicy({ cpuClock, maxLifetimeMs: Number.MAX_SAFE_INTEGER }))

      expect(sleepDelays, 'CPU saturation takes the bounded yield/rest delay instead of the normal poll interval').toContain(4)
      expect(readWorkerCooldown(dir)?.reason, 'sustained CPU saturation writes a persistent cooldown').toBe('cpu-saturation')
      expect(fs.existsSync(workerPidPath(dir)), 'CPU runaway retirement removes the worker pid file').toBe(false)
      expect(fs.existsSync(markerPath), 'the retirement drops the 5-minute health-check marker so a worker returns when the pause ends').toBe(false)
      const retiringLine = fs.readFileSync(path.join(dir, 'worker-errors.log'), 'utf8').split('\n').find((line) => line.includes('worker retiring after'))
      expect(retiringLine, 'the retirement line names how many embeds it threw away').toMatch(/retiring after cpu-saturation; cooldown \d+ms; 0 embeds in progress$/)
    } finally {
      for (const name of envNames) {
        const value = oldEnv[name]
        if (typeof value === 'string') process.env[name] = value
        else delete process.env[name]
      }
    }
  })
})
