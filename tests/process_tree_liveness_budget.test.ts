import type * as ChildProcessModule from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { stillRunning, type TreeEndSeam } from '../src/process_gone.js'
import type { TokenCarrierLookup } from '../src/process_tree.js'

// `ps` answers a scripted process table for `ps -A` (one table per call, the last one repeating) and a zombie for the pass.
const ps = vi.hoisted(() => ({ tables: [] as string[], listings: [] as string[][], timeouts: [] as number[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const scripted = ((file: string, args: readonly string[], opts?: { timeout?: number }) => {
    if (file !== 'ps') throw new Error(`unexpected helper ${file}`)
    if (args.includes('-A')) {
      const table = ps.tables.length > 1 ? ps.tables.shift() : ps.tables[0]
      return { status: 0, stdout: table ?? '', stderr: '', pid: 0, output: [], signal: null }
    }
    ps.listings.push([...args])
    ps.timeouts.push(opts?.timeout ?? -1)
    return { status: 0, stdout: '102 Z\n', stderr: '', pid: 0, output: [], signal: null }
  }) as unknown as typeof real.spawnSync
  return { ...real, spawnSync: scripted }
})

const { killProcessTree, killTokenCarriers } = await import('../src/process_tree.js')

const ROOT = 4000
const CHILD = 4001
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor

afterEach(() => {
  vi.restoreAllMocks()
  ps.tables = []
  ps.listings = []
  ps.timeouts = []
  Object.defineProperty(process, 'platform', realPlatform)
})

/** A clock the rows move by hand: a pause or a probe spends fake milliseconds, so no real time passes. */
function fakeClock(): { now: () => number; pause: (ms: number) => void; spend: (ms: number) => void } {
  let t = 0
  const spend = (ms: number): void => {
    t += ms
  }
  return { now: () => t, pause: spend, spend }
}

/** Runs the POSIX tree end for ROOT with scripted `ps -A` tables and a recording `process.kill`; returns the result and the signals sent. */
function posixTree(tables: string[], isGone: (pid: number) => boolean, clock: ReturnType<typeof fakeClock>): { result: ReturnType<typeof killProcessTree>; sent: string[] } {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
  ps.tables = tables
  const sent: string[] = []
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    sent.push(`${pid} ${String(signal)}`)
    return true
  }) as typeof process.kill)
  const seam: TreeEndSeam = { now: clock.now, pause: clock.pause, isGone }
  return { result: killProcessTree(ROOT, seam), sent }
}

describe('the liveness wait is one wall-clock budget', () => {
  it('a probe that costs 300 ms per call ends the wait after its second call, naming the pid', () => {
    const clock = fakeClock()
    let probes = 0
    const seam: TreeEndSeam = {
      now: clock.now,
      pause: clock.pause,
      isGone: () => {
        probes++
        clock.spend(300)
        return false
      },
    }
    expect(stillRunning([4242], seam), 'a pid never seen gone is returned for the caller to name').toEqual([4242])
    expect(probes, 'the wait ends once the 500 ms budget is spent, after the second probe').toBe(2)
  })

  it('a tree whose members are all gone on the first pass waits for no pause', () => {
    const clock = fakeClock()
    let pauses = 0
    const seam: TreeEndSeam = { now: clock.now, pause: (ms) => { pauses++; clock.pause(ms) }, isGone: () => true }
    expect(stillRunning([1, 2], seam), 'every member was seen gone').toEqual([])
    expect(pauses, 'no pause follows a pass that saw nothing alive').toBe(0)
  })

  it('the default pass reads every pid in one ps call and drops a zombie that call lists', () => {
    const clock = fakeClock()
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    const seam: TreeEndSeam = { now: clock.now, pause: clock.pause }
    expect(stillRunning([101, 102, 103], seam), 'the zombie 102 counts as ended, the others as running').toEqual([101, 103])
    expect(ps.listings[0]?.[3], 'the first pass asked ps about every pid in one call').toBe('101,102,103')
  })

  it('a fractional clock still hands ps an integer timeout', () => {
    const clock = fakeClock()
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    const seam: TreeEndSeam = { now: clock.now, pause: (ms) => clock.spend(ms + 0.25) }
    stillRunning([101], seam)
    expect(ps.timeouts.length, 'a later pass asked ps again, with the time left').toBeGreaterThan(1)
    for (const timeout of ps.timeouts) {
      expect(Number.isInteger(timeout), `ps timeout ${timeout} must be an unsigned integer for spawnSync`).toBe(true)
    }
  })
})

describe('a POSIX tree end accounts for every member it froze', () => {
  it('a frozen member not proven ours is resumed and named, never killed or counted ended', () => {
    const clock = fakeClock()
    const { result, sent } = posixTree([`${ROOT} 1\n${CHILD} ${ROOT}\n`, `${ROOT} 1\n`], (pid) => pid === ROOT, clock)
    expect(sent, 'the unproven member was frozen first').toContain(`${CHILD} SIGSTOP`)
    expect(sent, 'the unproven member was resumed so it is not left frozen').toContain(`${CHILD} SIGCONT`)
    expect(sent, 'the unproven member was not killed').not.toContain(`${CHILD} SIGKILL`)
    expect(result.ok, 'a member still running was reported as ended').toBe(false)
    expect(result.note, 'the note names the unproven member').toContain(`pid ${CHILD} stopped but not proven ours`)
  })

  it('a tree whose members are all proven and gone ends with no note', () => {
    const clock = fakeClock()
    const { result } = posixTree([`${ROOT} 1\n${CHILD} ${ROOT}\n`], () => true, clock)
    expect(result, 'a tree seen gone on the first pass has no note').toEqual({ ok: true })
  })
})

describe('the token carrier pass cap', () => {
  it('reaching the cap with carriers still found is a note naming them, not ok', () => {
    let listed = 0
    const io: TokenCarrierLookup = { list: () => [1000 + listed++], carries: () => true, signal: () => undefined }
    const result = killTokenCarriers('token', io, { isGone: () => true, pause: () => {} })
    expect(listed, 'the carrier passes stopped at the 64-pass cap').toBe(64)
    expect(result.ok, 'carriers may remain unseen past the cap, so the tree is not reported ended').toBe(false)
    expect(result.note, 'the note names the last carriers found').toContain('still found after 64 passes')
    expect(result.note, 'the note names the last carrier found').toContain('1063')
  })

  it('no carrier found ends with no note', () => {
    const io: TokenCarrierLookup = { list: () => [], carries: () => true, signal: () => undefined }
    expect(killTokenCarriers('token', io, { isGone: () => true, pause: () => {} }), 'nothing carried the token').toEqual({ ok: true })
  })
})
