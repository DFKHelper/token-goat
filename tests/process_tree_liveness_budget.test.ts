import type * as ChildProcessModule from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { groupHasLiveMember, stillRunning, type TreeEndSeam } from '../src/process_gone.js'
import type { TokenCarrierLookup } from '../src/process_tree.js'
import { installPosixPs, type PosixPsSeam } from './helpers/posix_ps_seam.js'

// `ps` answers a scripted process table for `ps -A` (one table per call, the last one repeating), a row per pid asked for `ps -p` (102 a zombie) unless `listed` scripts that run, and the group rows for `ps -A -o pid=,pgid=,stat=` from `groupListed`.
interface PsRun {
  status: number | null
  stdout: string
  error?: Error
}
const ps = vi.hoisted(() => ({
  tables: [] as string[],
  listings: [] as string[][],
  timeouts: [] as number[],
  listed: null as PsRun | null,
  listedThrows: false,
  groupListedThrows: false,
  groupListed: { status: 0, stdout: '' } as PsRun,
  onRun: null as ((args: readonly string[], timeout: number) => void) | null,
  killSignals: [] as (string | undefined)[],
  timeOut: false,
  timedOut: [] as string[],
  psTarget: '',
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const scripted = ((file: string, args: readonly string[], opts?: { timeout?: number; killSignal?: string }) => {
    if (file !== ps.psTarget) throw new Error(`unexpected helper ${file}`)
    ps.onRun?.(args, opts?.timeout ?? -1)
    ps.killSignals.push(opts?.killSignal)
    if (ps.timeOut) {
      const signal = opts?.killSignal ?? 'SIGTERM'
      ps.timedOut.push(signal)
      return { status: null, stdout: '', stderr: '', pid: 0, output: [], signal, error: Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
    }
    if (args.some((arg) => arg.includes('pgid='))) {
      if (ps.groupListedThrows) throw new Error('ps spawn refused')
      return { ...ps.groupListed, pid: 0, output: [], signal: null }
    }
    if (args.includes('-A')) {
      const table = ps.tables.length > 1 ? ps.tables.shift() : ps.tables[0]
      return { status: 0, stdout: table ?? '', stderr: '', pid: 0, output: [], signal: null }
    }
    ps.listings.push([...args])
    ps.timeouts.push(opts?.timeout ?? -1)
    if (ps.listedThrows) throw new Error('ps spawn refused')
    const pids = (args[3] ?? '').split(',')
    const rows = pids.map((pid) => `${pid} ${pid === '102' ? 'Z' : 'S'}\n`).join('')
    return { status: 0, stdout: rows, stderr: '', pid: 0, output: [], signal: null, ...ps.listed }
  }) as unknown as typeof real.spawnSync
  return { ...real, spawnSync: scripted }
})

const { killProcessTree, killTokenCarriers } = await import('../src/process_tree.js')
const { queryProcessCommandLine, terminateProcessTree } = await import('../src/resident_process.js')

const ROOT = 4000
const CHILD = 4001
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
let seam: PosixPsSeam | undefined

beforeEach(() => {
  seam = installPosixPs()
  ps.psTarget = seam.target
})

afterEach(() => {
  seam?.restore()
  seam = undefined
  vi.restoreAllMocks()
  ps.tables = []
  ps.listings = []
  ps.timeouts = []
  ps.listed = null
  ps.listedThrows = false
  ps.groupListedThrows = false
  ps.groupListed = { status: 0, stdout: '' }
  ps.onRun = null
  ps.killSignals = []
  ps.timeOut = false
  ps.timedOut = []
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
  // HAND-DERIVED: a listing row is `pid ppid <start>`; the start text is whatever ps prints for lstart, compared only for equality.
  const START = 'Sun Dec 27 02:35:42 2026'

  it('a frozen member that left the tree with the same start time is resumed, never killed, and named', () => {
    const clock = fakeClock()
    const { result, sent } = posixTree([`${ROOT} 1\n${CHILD} ${ROOT} ${START}\n`, `${ROOT} 1\n${CHILD} 1 ${START}\n`], (pid) => pid === ROOT, clock)
    expect(sent, 'the unproven member was frozen first').toContain(`${CHILD} SIGSTOP`)
    expect(sent, 'the unproven member with an unchanged start time was left paused').toContain(`${CHILD} SIGCONT`)
    expect(sent.indexOf(`${CHILD} SIGCONT`), 'the continue came before the stop').toBeGreaterThan(sent.indexOf(`${CHILD} SIGSTOP`))
    expect(sent, 'the unproven member was killed').not.toContain(`${CHILD} SIGKILL`)
    expect(result.ok, 'a member still running was reported as ended').toBe(false)
    expect(result.note, 'the note names the unproven member').toContain(`pid ${CHILD} stopped but not proven ours`)
  })

  it('a frozen member whose start time differs from the one recorded at the stop gets no signal after it', () => {
    const clock = fakeClock()
    const { sent } = posixTree([`${ROOT} 1\n${CHILD} ${ROOT} ${START}\n`, `${ROOT} 1\n${CHILD} 1 Sun Dec 27 03:00:00 2026\n`], (pid) => pid === ROOT, clock)
    expect(sent, 'the member was frozen first').toContain(`${CHILD} SIGSTOP`)
    expect(sent, 'a pid with another start time was sent a continue').not.toContain(`${CHILD} SIGCONT`)
    expect(sent, 'a pid with another start time was killed').not.toContain(`${CHILD} SIGKILL`)
  })

  it('a frozen member the last listing no longer shows, or never showed a start time for, gets no continue and no kill', () => {
    const gone = posixTree([`${ROOT} 1\n${CHILD} ${ROOT} ${START}\n`, `${ROOT} 1\n`], (pid) => pid === ROOT, fakeClock())
    expect(gone.sent, 'a member absent from the last listing was sent a continue').not.toContain(`${CHILD} SIGCONT`)
    expect(gone.sent, 'a member absent from the last listing was killed').not.toContain(`${CHILD} SIGKILL`)
    expect(gone.result.note, 'the note names the unproven member').toContain(`pid ${CHILD} stopped but not proven ours`)
    const unread = posixTree([`${ROOT} 1\n${CHILD} ${ROOT}\n`, `${ROOT} 1\n${CHILD} 1\n`], (pid) => pid === ROOT, fakeClock())
    expect(unread.sent, 'a member with no recorded start time was sent a continue').not.toContain(`${CHILD} SIGCONT`)
    expect(unread.sent, 'a member with no recorded start time was killed').not.toContain(`${CHILD} SIGKILL`)
  })

  it('a tree whose members are all proven and gone ends with no note', () => {
    const clock = fakeClock()
    const { result } = posixTree([`${ROOT} 1\n${CHILD} ${ROOT}\n`], () => true, clock)
    expect(result, 'a tree seen gone on the first pass has no note').toEqual({ ok: true })
  })
})

describe('a token carrier stopped by the pass is left stopped when it can no longer be read as ours', () => {
  // HAND-DERIVED: frozen while readable, then environ unreadable: not proven ours, so left stopped.
  /** A lookup whose carrier reads as ours until it is stopped; `startOf` answers the start time per call. */
  function lookupWith(sent: string[], startOf?: (pid: number) => string | undefined): TokenCarrierLookup {
    return {
      list: (_token, already) => (already.has(2001) ? [] : [2001]),
      carries: () => (sent.includes('2001 SIGSTOP') ? undefined : true),
      signal: (pid, signal) => {
        sent.push(`${pid} ${signal}`)
        return undefined
      },
      ...(startOf === undefined ? {} : { startOf }),
    }
  }

  it('a stopped carrier not proven ours at the kill is resumed when its start time is unchanged, never killed or counted ok', () => {
    const sent: string[] = []
    const result = killTokenCarriers('token', lookupWith(sent, () => 'T1'), { isGone: () => true, pause: () => {} })
    expect(sent, 'the carrier was not frozen first').toContain('2001 SIGSTOP')
    expect(sent, 'the carrier with an unchanged start time was left paused').toContain('2001 SIGCONT')
    expect(sent, 'a carrier not proven ours was killed').not.toContain('2001 SIGKILL')
    expect(result.ok, 'a carrier left unproven was reported ok').toBe(false)
    expect(result.note, 'the note does not name the carrier left unproven').toContain('pid 2001 stopped but not proven ours')
  })

  it('a stopped carrier whose start time changed, or that has no start time reader, gets no signal after the stop', () => {
    const changed: string[] = []
    killTokenCarriers('token', lookupWith(changed, () => (changed.includes('2001 SIGSTOP') ? 'T2' : 'T1')), { isGone: () => true, pause: () => {} })
    expect(changed, 'a pid with another start time was sent a continue').not.toContain('2001 SIGCONT')
    expect(changed, 'a pid with another start time was killed').not.toContain('2001 SIGKILL')
    const unread: string[] = []
    killTokenCarriers('token', lookupWith(unread), { isGone: () => true, pause: () => {} })
    expect(unread, 'a carrier with no start time reader was sent a continue').not.toContain('2001 SIGCONT')
    expect(unread, 'a carrier with no start time reader was killed').not.toContain('2001 SIGKILL')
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

describe('a ps run that lists no row for a pid re-probes that pid', () => {
  // Provenance: HAND-DERIVED from kill(2) (signal 0 answers ESRCH only for a pid that no longer exists, and EPERM for one owned by another user) and from the ps row rules; a failed or unparseable run keeps every pid running. Rows scripted through the ps mock.
  const allKilledOk = (): void => {
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
  }

  /** Signal 0 to pid 101 succeeds on the first probe and answers as scripted on the re-probe that follows a ps run which listed no row for it. */
  const reprobeAnswers = (answer: 'esrch' | 'eperm'): void => {
    let probes = 0
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid !== 101 || signal !== 0) return true
      probes++
      if (probes === 1) return true
      if (answer === 'esrch') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    }) as typeof process.kill)
  }

  it('a successful ps run that lists a zombie reads it as gone, and re-probes a pid it lists no row for', () => {
    allKilledOk()
    ps.listed = { status: 0, stdout: '103 S\n102 Z\n' }
    const clock = fakeClock()
    expect(stillRunning([101, 102, 103], { now: clock.now, pause: clock.pause }), 'pid 101 has no row but still answers signal 0, so it runs; 102 is a zombie, so only 101 and 103 are running').toEqual([101, 103])
  })

  it('an unlisted pid whose re-probe answers EPERM reads as running', () => {
    reprobeAnswers('eperm')
    ps.listed = { status: 0, stdout: '' }
    const clock = fakeClock()
    expect(stillRunning([101], { now: clock.now, pause: clock.pause }), 'EPERM on the re-probe means the pid exists under another user, so it is running').toEqual([101])
  })

  it('an unlisted pid whose re-probe answers ESRCH reads as gone', () => {
    reprobeAnswers('esrch')
    ps.listed = { status: 0, stdout: '' }
    const clock = fakeClock()
    expect(stillRunning([101], { now: clock.now, pause: clock.pause }), 'ESRCH on the re-probe is the exit race: the pid is gone').toEqual([])
  })

  it('a group probe after a ps run that spent the whole budget gets no time and reads busy without a second ps run', () => {
    reprobeAnswers('esrch')
    ps.listed = { status: 0, stdout: '' }
    const clock = fakeClock()
    const runs: string[][] = []
    const budgets: number[] = []
    ps.onRun = (args, timeout) => {
      runs.push([...args])
      clock.spend(timeout)
    }
    const seam: TreeEndSeam = {
      now: clock.now,
      pause: clock.pause,
      groupBusy: (pgid, budget) => {
        budgets.push(budget)
        return groupHasLiveMember(pgid, budget)
      },
    }
    expect(stillRunning([101], seam), 'the group of 101 is busy: its probe had no budget left to read the group').toEqual([101])
    expect(budgets, 'the group probe was handed the 0 ms the ps run left').toEqual([0])
    expect(runs.filter((args) => args.some((arg) => arg.includes('pgid='))), 'no ps run listed the group').toEqual([])
  })

  it('a ps run that exits non-zero keeps every pid it was asked about running', () => {
    allKilledOk()
    ps.listed = { status: 1, stdout: '' }
    const clock = fakeClock()
    expect(stillRunning([101, 102, 103], { now: clock.now, pause: clock.pause }), 'a failed ps run is not evidence that a pid is gone').toEqual([101, 102, 103])
  })

  it('a ps run that could not start keeps every pid it was asked about running', () => {
    allKilledOk()
    ps.listed = { status: null, stdout: '', error: new Error('spawnSync ps ENOENT') }
    const clock = fakeClock()
    expect(stillRunning([101, 102, 103], { now: clock.now, pause: clock.pause }), 'a spawn error is a failed run').toEqual([101, 102, 103])
  })

  it('a successful ps run whose rows do not parse keeps every pid running', () => {
    allKilledOk()
    ps.listed = { status: 0, stdout: 'garbage here\n' }
    const clock = fakeClock()
    expect(stillRunning([101, 102, 103], { now: clock.now, pause: clock.pause }), 'unparseable output is a failed run').toEqual([101, 102, 103])
  })
})

describe('every ps run ends a timed-out child with SIGKILL, so a ps that ignores SIGTERM cannot hold the wait', () => {
  // Provenance: HAND-DERIVED from the spawnSync contract (a run past its timeout is ended with killSignal, SIGTERM unless set) and from the failed-run rule (a timed-out run is a failed run, so its pids read running or busy). Rows scripted through the ps mock; no process is spawned.
  it('the default pass, the group probe and the command-line query pass killSignal SIGKILL to every ps run', () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    const clock = fakeClock()
    stillRunning([101], { now: clock.now, pause: clock.pause })
    groupHasLiveMember(4242, 500)
    queryProcessCommandLine(4242)
    expect(ps.killSignals.length, 'the rows ran ps').toBeGreaterThan(0)
    expect([...new Set(ps.killSignals)], 'no ps run was left on the SIGTERM default').toEqual(['SIGKILL'])
  })

  it('a ps run that times out is ended with SIGKILL, and its pids read running or busy', () => {
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    ps.timeOut = true
    const clock = fakeClock()
    expect(stillRunning([101, 102], { now: clock.now, pause: clock.pause }), 'a timed-out run is a failed run, so no pid it asked about reads gone').toEqual([101, 102])
    expect(groupHasLiveMember(4242, 500), 'a timed-out group listing reads the group busy').toBe(true)
    expect([...new Set(ps.timedOut)], 'each timed-out ps child was ended with SIGKILL').toEqual(['SIGKILL'])
  })
})

describe('a POSIX group kill ends the tree only once the group is empty', () => {
  // Provenance: HAND-DERIVED from kill(2) (signal 0 to -pgid answers ESRCH only when the group has no member; EPERM means a member exists) and from the ps -A pgid rows the group probe reads; the Atomics.wait pauses and performance.now are one fake clock, so no real time passes.
  const esrch = (): never => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  }

  /** Runs terminateProcessTree(ROOT, true) on a POSIX host with the leader's and the group's signal-0 probes answering as scripted. */
  function posixGroupKill(script: { leaderProbe: 'esrch' | 'alive'; groupProbe: 'esrch' | 'eperm' | 'alive' }): { result?: boolean; thrown?: unknown; sent: string[] } {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' })
    let t = 0
    vi.spyOn(performance, 'now').mockImplementation(() => t)
    vi.spyOn(Atomics, 'wait').mockImplementation(((_view: Int32Array, _index: number, _value: number, ms?: number) => {
      t += ms ?? 0
      return 'timed-out'
    }) as typeof Atomics.wait)
    const sent: string[] = []
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      sent.push(`${pid} ${String(signal)}`)
      if (pid === ROOT && signal === 0 && script.leaderProbe === 'esrch') esrch()
      if (pid === -ROOT && signal === 0) {
        if (script.groupProbe === 'esrch') esrch()
        if (script.groupProbe === 'eperm') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
      }
      return true
    }) as typeof process.kill)
    try {
      return { result: terminateProcessTree(ROOT, true), sent }
    } catch (error) {
      return { thrown: error, sent }
    }
  }

  it('a group probe that still finds a member after the leader is gone does not end the tree', () => {
    const run = posixGroupKill({ leaderProbe: 'esrch', groupProbe: 'eperm' })
    expect(run.sent, 'the group was signalled').toContain(`-${ROOT} SIGKILL`)
    expect(run.result, 'a live group member keeps the tree from reading as ended').toBe(false)
  })

  it('a group probe answering ESRCH ends the tree', () => {
    const run = posixGroupKill({ leaderProbe: 'esrch', groupProbe: 'esrch' })
    expect(run.result, 'an empty group after the leader is gone is ended').toBe(true)
  })

  it('a group whose only member is an unreaped zombie ends the tree', () => {
    ps.listed = { status: 0, stdout: `${ROOT} Z\n` }
    ps.groupListed = { status: 0, stdout: `${ROOT} ${ROOT} Z\n` }
    const run = posixGroupKill({ leaderProbe: 'alive', groupProbe: 'alive' })
    expect(run.result, 'a zombie member is no longer running, so the group is empty').toBe(true)
  })

  it('a group that still has a live member after the leader is gone does not end the tree', () => {
    ps.groupListed = { status: 0, stdout: `${CHILD} ${ROOT} S\n` }
    const run = posixGroupKill({ leaderProbe: 'esrch', groupProbe: 'alive' })
    expect(run.result, 'the live member 4001 keeps the group busy').toBe(false)
  })

  it('a failed group listing keeps the group busy', () => {
    ps.groupListed = { status: null, stdout: '', error: new Error('spawnSync ps ETIMEDOUT') }
    const run = posixGroupKill({ leaderProbe: 'esrch', groupProbe: 'alive' })
    expect(run.result, 'an unreadable group is not evidence it is empty').toBe(false)
  })

  it('a group listing that throws after the group kill sends one SIGKILL and never signals the pid a second time', () => {
    ps.groupListedThrows = true
    const run = posixGroupKill({ leaderProbe: 'alive', groupProbe: 'alive' })
    expect(run.sent.filter((call) => call.endsWith('SIGKILL')), 'one SIGKILL reached the group, and the fallback did not signal the pid again').toEqual([`-${ROOT} SIGKILL`])
    expect(run.thrown, 'the check error surfaces to the caller').toBeInstanceOf(Error)
  })
})
