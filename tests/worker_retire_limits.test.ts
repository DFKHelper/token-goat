/** Retire at an idle point past a ceiling, removing only this daemon's own pid file. Real loop and drain. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as Preflight from '../src/embed_preflight.js'
import type * as Reconcile from '../src/reconcile_requests.js'
import { closeDb, getDb } from '../src/db.js'
import { appendDirtyQueuePaths, dirtyQueuePathFor, pendingDirtyPathKeys, readPendingDirtyPathsStrict, type DirtyQueueReadIo } from '../src/dirty_queue.js'
import { normalizePath } from '../src/paths.js'
import { resolveMaxLifetimeMs, resolveMaxRssBytes, runWorkerLoop, type WorkerRetirePolicy } from '../src/worker.js'
import { readPidFile, reclaimWorkerPidFile, workerErrorLogPath, workerPidPath } from '../src/worker_lifecycle.js'

// The model download is held, so no embed starts and an idle point is reachable.
const embedHold = vi.hoisted(() => ({ held: true }))
vi.mock('../src/embed_preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Preflight>()
  return { ...actual, modelDownloadHeld: (now?: number) => embedHold.held || actual.modelDownloadHeld(now) }
})

// The loop awaits this once per cycle, after its drain: counting calls waits for whole cycles, not time.
const cycles = vi.hoisted(() => ({ count: 0, waiters: [] as Array<{ at: number; resolve: () => void }> }))
vi.mock('../src/reconcile_requests.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Reconcile>()
  return {
    ...actual,
    drainReconcileRequestsAsync: (...args: Parameters<typeof actual.drainReconcileRequestsAsync>) => {
      cycles.count++
      for (const w of cycles.waiters) if (cycles.count >= w.at) w.resolve()
      cycles.waiters = cycles.waiters.filter((w) => cycles.count < w.at)
      return actual.drainReconcileRequestsAsync(...args)
    },
  }
})

const dirs: string[] = []

/** A fresh data dir that is also a project root, so a queued file indexes through the real drain. */
function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-retire-limits-'))
  dirs.push(dir)
  fs.mkdirSync(path.join(dir, '.git'))
  return dir
}

/** Resolves once `n` drain cycles have run in total. */
function cyclesReach(n: number): Promise<void> {
  if (cycles.count >= n) return Promise.resolve()
  return new Promise((resolve) => cycles.waiters.push({ at: n, resolve }))
}

/** 'retired' once the loop has returned; 'running' when `after` more cycles ran with it still going. */
async function outcomeAfterCycles(loop: Promise<void>, after: number): Promise<'retired' | 'running'> {
  const target = cycles.count + after
  return Promise.race([loop.then(() => 'retired' as const), cyclesReach(target).then(() => 'running' as const)])
}

/** A loop policy whose grace and idle periods cannot fire, so only the ceilings under test retire it. */
function policy(over: Pick<WorkerRetirePolicy, 'clockMs' | 'rssBytes' | 'maxLifetimeMs' | 'maxRssBytes'>): WorkerRetirePolicy {
  return { pidFileGraceMs: 3_600_000, idleExitMs: 3_600_000, ...over }
}

/** Runs `fn` with the named variables set (undefined unsets one), then restores them. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      // best-effort
    }
  }
})

describe('the daemon retires at an idle point once a ceiling is passed', () => {
  it('stays up while under its lifetime, retires once past it, and removes its own pid file', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const clock = { now: 0 }
    const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs: () => clock.now, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }))

    expect(await outcomeAfterCycles(loop, 3), 'under the lifetime ceiling the loop keeps running').toBe('running')

    clock.now = 5_000
    expect(await outcomeAfterCycles(loop, 3), 'past the lifetime ceiling the loop retires at its next idle point').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'its own pid file is removed on retirement').toBe(false)
  })

  it('stays up while under its memory ceiling and retires once resident memory goes over it', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const rss = { bytes: 500 }
    const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs: () => 0, rssBytes: () => rss.bytes, maxLifetimeMs: 1_000_000, maxRssBytes: 1_000 }))

    expect(await outcomeAfterCycles(loop, 3), 'under the RSS ceiling the loop keeps running').toBe('running')

    rss.bytes = 2_000
    expect(await outcomeAfterCycles(loop, 3), 'over the RSS ceiling the loop retires at its next idle point').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'its own pid file is removed on retirement').toBe(false)
  })

  it('retires past a ceiling only once an edit queued after the drain is indexed', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const changed = path.join(dir, 'changed.ts')
    fs.writeFileSync(changed, 'export const changed = 1\n')
    // The loop reads the clock for its lifetime start, then at its first quiet check, where the edit lands.
    let reads = 0
    const clockMs = (): number => {
      reads++
      if (reads === 2) appendDirtyQueuePaths(dir, [changed])
      return reads === 1 ? 0 : 5_000
    }
    const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }))

    expect(await outcomeAfterCycles(loop, 6), 'past its lifetime ceiling the loop retires after the queued edit is drained').toBe('retired')
    expect(pendingDirtyPathKeys(dir).size, 'no edit is left in the dirty queue at retirement').toBe(0)
    expect(fs.existsSync(workerPidPath(dir)), 'its own pid file is removed on retirement').toBe(false)
  })

  it('a passed ceiling lets the next edit start a fresh worker inside the throttle window', async () => {
    const dir = scratch()
    const saved = { spawn: process.env['TOKEN_GOAT_NO_WORKER_SPAWN'], defer: process.env['TG_SESSION_START_DEFER_WORKER'] }
    // The spawn decision runs; a deferred spawn writes a wake request, counted here instead of forking.
    delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
    process.env['TG_SESSION_START_DEFER_WORKER'] = '1'
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const wakes = (): number => stderr.mock.calls.filter(([chunk]) => String(chunk).includes('TG_WORKER_WAKE_V1')).length
    // One edit hook as its own process runs it: a fresh module, so the once-per-process wake latch resets.
    const editHookStarts = async (): Promise<number> => {
      vi.resetModules()
      const lifecycle = await import('../src/worker_lifecycle.js')
      const before = wakes()
      lifecycle.ensureWorkerAlive(dir)
      return wakes() - before
    }
    try {
      expect(await editHookStarts(), 'the first edit finds no worker and starts one').toBe(1)
      const clock = { now: 0 }
      const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs: () => clock.now, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }))
      expect(await outcomeAfterCycles(loop, 3), 'under the lifetime ceiling the worker keeps running').toBe('running')
      clock.now = 5_000
      expect(await outcomeAfterCycles(loop, 3), 'past the lifetime ceiling the worker retires at its idle point').toBe('retired')
      appendDirtyQueuePaths(dir, [path.join(dir, 'changed.ts')])
      expect(await editHookStarts(), 'an edit that queues work after the retirement starts a fresh worker at once').toBe(1)
      expect(await editHookStarts(), 'a second edit before that worker claims its pid file does not start another').toBe(0)
    } finally {
      stderr.mockRestore()
      if (saved.spawn === undefined) delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
      else process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = saved.spawn
      if (saved.defer === undefined) delete process.env['TG_SESSION_START_DEFER_WORKER']
      else process.env['TG_SESSION_START_DEFER_WORKER'] = saved.defer
    }
  })

  it('finishes a queued drain before a passed ceiling retires it', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const files = ['alpha', 'beta'].map((name) => {
      const file = path.join(dir, `${name}.ts`)
      fs.writeFileSync(file, `export function ${name}(): number {\n  return 1\n}\n`)
      return normalizePath(file)
    })
    expect(appendDirtyQueuePaths(dir, files)).toBe(true)
    // Over the memory ceiling from cycle one; retirement waits for an idle point, so the batch drains first.
    const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs: () => 0, rssBytes: () => 2_000, maxLifetimeMs: 1_000_000, maxRssBytes: 1_000 }))

    expect(await outcomeAfterCycles(loop, 5), 'the loop retires after it has drained the queue').toBe('retired')
    const db = getDb(path.join(dir, 'global.db'))
    for (const name of ['alpha', 'beta']) {
      const indexed = (db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE name = ?').get(name) as { n: number }).n
      expect(indexed, `the queued file that defines ${name} is indexed before the loop returns`).toBe(1)
    }
  })

  it('leaves a pid file that names another process in place', async () => {
    const dir = scratch()
    const otherPid = 987654
    fs.writeFileSync(workerPidPath(dir), `${otherPid}\n`)
    const loop = runWorkerLoop(dir, 5, () => false, policy({ clockMs: () => 0, rssBytes: () => 2_000, maxLifetimeMs: 1_000_000, maxRssBytes: 1_000 }))

    expect(await outcomeAfterCycles(loop, 5), 'the loop retires past its memory ceiling').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'a pid file naming another process is left in place').toBe(true)
    expect(fs.readFileSync(workerPidPath(dir), 'utf8').trim(), 'and it still names that process').toBe(String(otherPid))
  })

  it('takes the memory ceiling from the environment when the policy leaves it unset', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    // Read when the loop starts, before its first await: the variable only has to be set for the call.
    const loop = withEnv({ TG_WORKER_MAX_RSS_BYTES: '1' }, () => runWorkerLoop(dir, 5, () => false, { pidFileGraceMs: 3_600_000, idleExitMs: 3_600_000 }))
    expect(await outcomeAfterCycles(loop, 5), 'a 1-byte memory ceiling from the environment retires the loop').toBe('retired')
  })
})

// Reads the queue as the real loop does, so a test swaps out only the read it wants to fail.
const realDirtyQueueIo: DirtyQueueReadIo = { readText:(file) => fs.readFileSync(file, 'utf8'), readDir: (d) => fs.readdirSync(d) }

/** A file-system error carrying the code the platform reports, so a test can make one read fail. */
function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code })
}

describe('the daemon keeps a ceiling retire for a queue it cannot read', () => {
  /** Runs the loop past its lifetime ceiling with the queue read through `io`, then stops it. */
  async function ceilingOutcome(dir: string, io: DirtyQueueReadIo): Promise<'retired' | 'running'> {
    const clock = { now: 0 }
    const stop = { now: false }
    const retire = { ...policy({ clockMs: () => clock.now, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }), dirtyQueueIo: io }
    const loop = runWorkerLoop(dir, 5, () => stop.now, retire)
    // Under the ceiling first: the lifetime start is taken at 0, then the clock moves past it.
    expect(await outcomeAfterCycles(loop, 2), 'under the lifetime ceiling the loop keeps running').toBe('running')
    clock.now = 5_000
    const outcome = await outcomeAfterCycles(loop, 3)
    stop.now = true
    await loop
    return outcome
  }

  /** The worker error log's text, empty when nothing has been logged yet. */
  function errorLog(dir: string): string {
    return fs.existsSync(workerErrorLogPath(dir)) ? fs.readFileSync(workerErrorLogPath(dir), 'utf8') : ''
  }

  it('keeps the loop up past its lifetime ceiling while dirty.txt cannot be read, and logs why', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '')
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText:(file) => {
        if (file === dirtyQueuePathFor(dir)) throw fsError('EPERM')
        return fs.readFileSync(file, 'utf8')
      },
    }
    expect(await ceilingOutcome(dir, io), 'past the lifetime ceiling an unreadable dirty.txt keeps the loop running').toBe('running')
    expect(errorLog(dir), 'the refused retire names the unreadable queue in the worker error log').toContain('retire could not read the dirty queue')
    expect(fs.existsSync(workerPidPath(dir)), 'nothing retired, so the pid file stays').toBe(true)
  })

  it('keeps the loop up past its lifetime ceiling while the queue directory cannot be listed', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const io: DirtyQueueReadIo = { ...realDirtyQueueIo, readDir: () => { throw fsError('EPERM') } }
    expect(await ceilingOutcome(dir, io), 'past the lifetime ceiling an unlistable queue directory keeps the loop running').toBe('running')
    expect(errorLog(dir), 'the refused retire names the unreadable queue in the worker error log').toContain('retire could not read the dirty queue')
    expect(fs.existsSync(workerPidPath(dir)), 'nothing retired, so the pid file stays').toBe(true)
  })

  it('retires past its lifetime ceiling when the queue and its directory are absent', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const io: DirtyQueueReadIo = { readText:() => { throw fsError('ENOENT') }, readDir: () => { throw fsError('ENOENT') } }
    expect(await ceilingOutcome(dir, io), 'an absent queue reads as empty, so the ceiling retire proceeds').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'its own pid file is removed on retirement').toBe(false)
  })

  it('still exits at its idle point when dirty.txt can never be read', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    // The first clock read takes the lifetime start at 0; every later read is past the ceiling.
    let reads = 0
    const clockMs = (): number => (reads++ === 0 ? 0 : 5_000)
    const io: DirtyQueueReadIo = { ...realDirtyQueueIo, readText:() => { throw fsError('EPERM') } }
    const retire = { ...policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }), idleExitMs: 0, dirtyQueueIo: io }
    const loop = runWorkerLoop(dir, 5, () => false, retire)
    expect(await outcomeAfterCycles(loop, 3), 'an unreadable queue does not keep the worker past its idle period').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'the ceiling did not retire it, so this was the idle exit and the pid file stays').toBe(true)
  })

  it('logs an unreadable queue once for this state, however many idle polls pass over the ceiling', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '')
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText: (file) => {
        if (file === dirtyQueuePathFor(dir)) throw fsError('EPERM')
        return fs.readFileSync(file, 'utf8')
      },
    }
    expect(await ceilingOutcome(dir, io), 'past the lifetime ceiling an unreadable dirty.txt keeps the loop running').toBe('running')
    const refusals = errorLog(dir).split('\n').filter((line) => line.includes('retire could not read the dirty queue'))
    expect(refusals, 'the refused retire is logged once for this state, not once per idle poll').toHaveLength(1)
    expect(refusals[0], 'and the logged line is not rewritten with a repeat count on each poll').not.toMatch(/repeated/)
  })
})

describe('a ceiling retire re-checks the queue after it removes its pid file', () => {
  it('re-claims the pid file for an edit that lands in the window, then drains it before retiring', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const changed = path.join(dir, 'changed.ts')
    fs.writeFileSync(changed, 'export function changed(): number {\n  return 1\n}\n')
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '')
    // The producer's append lands after the check has read the queue empty and before the pid file is removed.
    let checkReads = 0
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText: (file) => {
        // The drain may have claimed the queue file away already, so a missing file reads as empty before the append.
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        if (file === dirtyQueuePathFor(dir) && checkReads++ === 0) appendDirtyQueuePaths(dir, [changed])
        return text
      },
    }
    // The first clock read takes the lifetime start at 0; every later read is past the ceiling.
    let reads = 0
    const clockMs = (): number => (reads++ === 0 ? 0 : 5_000)
    const retire = { ...policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }), dirtyQueueIo: io }
    const loop = runWorkerLoop(dir, 5, () => false, retire)

    expect(await outcomeAfterCycles(loop, 6), 'past its lifetime ceiling the worker retires once the window edit is drained').toBe('retired')
    expect(pendingDirtyPathKeys(dir).size, 'the edit that landed in the window is drained, not stranded').toBe(0)
    const db = getDb(path.join(dir, 'global.db'))
    const indexed = (db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE name = ?').get('changed') as { n: number }).n
    expect(indexed, 'the edited file is indexed before the loop returns').toBe(1)
    expect(fs.existsSync(workerPidPath(dir)), 'its own pid file is removed on the final retirement').toBe(false)
  })

  it('drains an edit re-claimed in the retire window before an idle exit that is already due', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const changed = path.join(dir, 'changed.ts')
    fs.writeFileSync(changed, 'export function changed(): number {\n  return 1\n}\n')
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '')
    // The append lands after the check reads the queue empty and before the pid file is re-checked.
    let checkReads = 0
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText: (file) => {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        if (file === dirtyQueuePathFor(dir) && checkReads++ === 0) appendDirtyQueuePaths(dir, [changed])
        return text
      },
    }
    let reads = 0
    const clockMs = (): number => (reads++ === 0 ? 0 : 5_000)
    // An idle threshold of 0 is already due in the iteration that re-claims the pid file.
    const retire = {
      ...policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }),
      idleExitMs: 0,
      dirtyQueueIo: io,
    }
    const loop = runWorkerLoop(dir, 5, () => false, retire)

    expect(await outcomeAfterCycles(loop, 6), 'the loop exits only after the re-claimed edit is drained').not.toBe('running')
    expect(pendingDirtyPathKeys(dir).size, 'the edit re-claimed in the window is drained, not stranded by the idle exit').toBe(0)
    const db = getDb(path.join(dir, 'global.db'))
    const indexed = (db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE name = ?').get('changed') as { n: number }).n
    expect(indexed, 'the re-claimed edit is indexed before the loop returns').toBe(1)
  })

  it('exits without touching the pid file when another claimant takes the slot before the re-claim', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const changed = path.join(dir, 'changed.ts')
    fs.writeFileSync(changed, 'export function changed(): number {\n  return 1\n}\n')
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(dirtyQueuePathFor(dir), '')
    const otherPid = 987654
    // Queue read 1 is the check, before the append; queue read 2 is the re-check, after another claimant wrote its pid.
    let queueReads = 0
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText: (file) => {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        if (file === dirtyQueuePathFor(dir)) {
          queueReads++
          if (queueReads === 1) appendDirtyQueuePaths(dir, [changed])
          if (queueReads === 2) fs.writeFileSync(workerPidPath(dir), `${otherPid}\n`)
        }
        return text
      },
    }
    let reads = 0
    const clockMs = (): number => (reads++ === 0 ? 0 : 5_000)
    const retire = { ...policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }), dirtyQueueIo: io }
    const loop = runWorkerLoop(dir, 5, () => false, retire)

    expect(await outcomeAfterCycles(loop, 6), 'the worker exits once it finds another claimant holding the slot').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'the other claimant pid file is left in place').toBe(true)
    expect(fs.readFileSync(workerPidPath(dir), 'utf8').trim(), 'and it still names that claimant').toBe(String(otherPid))
    expect(pendingDirtyPathKeys(dir).size, 'the edit is left for the claimant to drain').toBe(1)
  })

  it('retires with the edit queued and leaves an empty pid file that reads as not running', async () => {
    const dir = scratch()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    const changed = path.join(dir, 'changed.ts')
    // The append lands after the check reads the queue empty, so the ceiling retire re-claims the slot.
    let checkReads = 0
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText: (file) => {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        if (file === dirtyQueuePathFor(dir) && checkReads++ === 0) appendDirtyQueuePaths(dir, [changed])
        return text
      },
    }
    let reads = 0
    const clockMs = (): number => (reads++ === 0 ? 0 : 5_000)
    // The re-claim's write fails after its exclusive create has made the file.
    const retire = {
      ...policy({ clockMs, rssBytes: () => 0, maxLifetimeMs: 1_000, maxRssBytes: 1_000_000 }),
      dirtyQueueIo: io,
      pidFileWriter: (pidPath: string) => { fs.writeFileSync(pidPath, '', { flag: 'wx' }); throw fsError('ENOSPC') },
    }
    const loop = runWorkerLoop(dir, 5, () => false, retire)

    expect(await outcomeAfterCycles(loop, 6), 'a failed re-claim retires the worker').toBe('retired')
    expect(fs.existsSync(workerPidPath(dir)), 'the failed write leaves its pid file for the next producer').toBe(true)
    expect(fs.readFileSync(workerPidPath(dir), 'utf8'), 'and that file is empty').toBe('')
    expect(readPidFile(dir), 'the reader ensureWorkerAlive uses reads it as not running').toBeNull()
    expect(pendingDirtyPathKeys(dir).size, 'the edit stays queued for the next producer').toBe(1)
  })

  it('a failed open leaves another claimant pid file byte-identical', () => {
    const dir = scratch()
    // Another claimant's exclusive create has landed and it has not written its pid yet.
    fs.writeFileSync(workerPidPath(dir), '')
    const before = fs.readFileSync(workerPidPath(dir))

    expect(() => reclaimWorkerPidFile(dir, process.pid, () => { throw fsError('EPERM') }), 'the failed open rethrows').toThrow('EPERM')
    expect(fs.existsSync(workerPidPath(dir)), 'the other claimant file is not removed').toBe(true)
    expect(fs.readFileSync(workerPidPath(dir)).equals(before), 'and it stays byte-identical').toBe(true)
  })
})

describe('readPendingDirtyPathsStrict', () => {
  it('throws for a draining file it cannot read instead of reading the queue as empty', () => {
    const dir = scratch()
    fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
    fs.writeFileSync(`${dirtyQueuePathFor(dir)}.draining`, '')
    const io: DirtyQueueReadIo = {
      ...realDirtyQueueIo,
      readText:(file) => {
        if (file.endsWith('.draining')) throw fsError('EBUSY')
        return fs.readFileSync(file, 'utf8')
      },
    }
    expect(() => readPendingDirtyPathsStrict(dir, io), 'a locked draining file is an unknown queue, not an empty one').toThrow('EBUSY')
  })
})

describe('the ceilings resolve from their environment variables', () => {
  it('defaults to 24 hours of lifetime and 1 GiB of resident memory', () => {
    withEnv({ TG_WORKER_MAX_LIFETIME_MS: undefined, TG_WORKER_MAX_RSS_BYTES: undefined }, () => {
      expect(resolveMaxLifetimeMs()).toBe(24 * 60 * 60 * 1000)
      expect(resolveMaxRssBytes()).toBe(1024 * 1024 * 1024)
    })
  })

  it.each(['', 'soon', '0', '-5', '1e9', '2G', '1h', ' 5 '])('ignores the environment value %j and keeps the defaults', (bad) => {
    withEnv({ TG_WORKER_MAX_LIFETIME_MS: bad, TG_WORKER_MAX_RSS_BYTES: bad }, () => {
      expect(resolveMaxLifetimeMs(), 'lifetime falls back to 24 hours').toBe(24 * 60 * 60 * 1000)
      expect(resolveMaxRssBytes(), 'rss falls back to 1 GiB').toBe(1024 * 1024 * 1024)
    })
  })

  it('takes a positive integer from each variable', () => {
    withEnv({ TG_WORKER_MAX_LIFETIME_MS: '90000', TG_WORKER_MAX_RSS_BYTES: '4096' }, () => {
      expect(resolveMaxLifetimeMs()).toBe(90_000)
      expect(resolveMaxRssBytes()).toBe(4096)
    })
  })
})
