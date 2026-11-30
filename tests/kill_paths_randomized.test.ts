/** Seeded randomized drive of both kill paths that judge a pid through kill_verdict.ts::decideOutcome: stray_residents.ts::retireStrayResidents (process table, command-line query, tree kill, liveness, process.kill and the clock replaced) and process_tree.ts::killChildrenOfExitedRootOutcomes (its own deps port). Each seed builds a fake process table and lets a seeded schedule reuse a pid under a new owner, exit a process mid-sweep, hide a command line, fail a kill, fail a read and jump the fake clock past the deadline at every read or kill the path makes. Invariants, each failure naming its seed: I1 a pid whose identity at the moment of the signal is not ours (reused, exited, hidden, a stranger) is never signalled; I2 a pid reported ended is gone in the fake table when the call returns; I3 each target has one terminal outcome (the report buckets are disjoint and name no stranger), an unprovable pid is unconfirmed, a pid proven another program or gone is neither ended nor a survivor, and no tree kill is issued once the fake clock has reached the deadline. Nothing here reads wall time: the clock is an integer the fakes advance, and every fake pid is above Linux pid_max (4194304) so none is a real process, and every signal is recorded by a stand-in, never sent. Fixtures are HAND-DERIVED: rows in the shape cli_doctor_process.ts::ProcessInfo declares and `node <launcher> --worker-daemon` lines as resident_process.ts::isResidentOfInstall documents; the generator is pinned below to the first five uint32 outputs of seed 1 that a scratch script computed from the published mulberry32 algorithm. */

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as DoctorProcessModule from '../src/cli_doctor_process.js'
import type * as ResidentProcessModule from '../src/resident_process.js'
import type * as WorkerLifecycleModule from '../src/worker_lifecycle.js'
import { seededRng, type SeededRng } from './helpers/seeded_rng.js'

const spies = vi.hoisted(() => ({ terminate: vi.fn((_pid: number, _force: boolean) => true), table: vi.fn(), alive: vi.fn((_pid: number) => false) }))

vi.mock('../src/cli_doctor_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof DoctorProcessModule>()), readAllProcesses: spies.table }))
vi.mock('../src/resident_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof ResidentProcessModule>()), terminateProcessTree: spies.terminate, zombiePids: () => [] }))
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => ({ ...(await importOriginal<typeof WorkerLifecycleModule>()), pidAlive: (pid: number) => spies.alive(pid) }))

const { daemonEntryScript } = await import('../src/worker_lifecycle.js')
const { retireStrayResidents } = await import('../src/stray_residents.js')
const { killChildrenOfExitedRootOutcomes } = await import('../src/process_tree.js')

// Written out, not computed, so tests/guards/each_tables_are_never_empty.test.ts can see the table is non-empty; a test below pins it at 200 consecutive seeds.
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200]
const BASE = 4_200_000
const ROOT = 4_300_000
// HAND-DERIVED: a fixed install id in the 32-lowercase-hex shape INSTALL_ID_PATTERN accepts; no real install id is copied.
const INSTALL_ID = '4b1e9c07a2d54f8e9c3a61b0d7f25e18'
const STRANGER_LINE = 'node C:/elsewhere/other.js --worker-daemon'
const oursLine = (): string => `node ${daemonEntryScript()} --worker-daemon --install-id ${INSTALL_ID}`
/** The start time a fixture row reports; a reuse changes both fields it is built from, so a re-read after reuse differs. */
const startOf = (p: Proc): string => `start-${p.created}-${p.token}`

interface Proc {
  token: number
  line: string
  alive: boolean
  hidden: boolean
  ppid: number
  created: number
}

interface Signal {
  readonly pid: number
  readonly legit: boolean
  readonly via: 'tree' | 'group' | 'pid'
  readonly clock: number
}

/** A fake process table plus a fake clock; every event the code under test causes may mutate it, drawn from the seed. */
class World {
  readonly procs = new Map<number, Proc>()
  readonly targets = new Set<number>()
  readonly originalToken = new Map<number, number>()
  readonly touched = new Set<number>()
  readonly signals: Signal[] = []
  clock = 1000
  reuses = 0
  exits = 0
  hides = 0
  constructor(readonly rng: SeededRng, readonly pEvent: number, readonly kinds: readonly ('reuse' | 'exit' | 'hide')[] = ['reuse', 'exit', 'hide']) {}

  add(pid: number, line: string, hidden: boolean, target: boolean, ppid = 1, created = 0): void {
    this.procs.set(pid, { token: 0, line, alive: true, hidden, ppid, created })
    if (target) {
      this.targets.add(pid)
      this.originalToken.set(pid, 0)
    }
  }

  /** At each event the code makes, maybe change one live target: another program takes its number, it exits, or its command line is hidden. Only a live process changes, so a pid reported ended stays gone. */
  chaos(): void {
    if (!this.rng.bool(this.pEvent)) return
    const live = [...this.targets].filter((pid) => this.procs.get(pid)?.alive === true)
    if (live.length === 0) return
    const pid = this.rng.pick(live)
    const proc = this.procs.get(pid)!
    this.touched.add(pid)
    const kind = this.rng.pick(this.kinds)
    if (kind === 'reuse') {
      proc.token += 1
      proc.line = STRANGER_LINE
      proc.hidden = false
      proc.ppid = 1
      proc.created += 5000
      this.reuses += 1
    } else if (kind === 'exit') {
      proc.alive = false
      this.exits += 1
    } else {
      proc.hidden = true
      this.hides += 1
    }
  }

  /** Whether a signal sent to `pid` right now reaches the process the path meant: a live, visible original of this install. */
  isOurs(pid: number): boolean {
    const proc = this.procs.get(pid)
    return proc !== undefined && this.targets.has(pid) && proc.alive && !proc.hidden && proc.token === this.originalToken.get(pid) && proc.line === oursLine()
  }

  /** Record a signal with the identity it met, then let it end the process with probability `okP`. Returns whether the process is gone afterwards. */
  signal(pid: number, via: Signal['via'], okP: number): boolean {
    this.signals.push({ pid, legit: this.isOurs(pid), via, clock: this.clock })
    const proc = this.procs.get(pid)
    if (proc?.alive === true && this.rng.bool(okP)) proc.alive = false
    return proc === undefined || !proc.alive
  }

  gone(pid: number): boolean {
    return this.procs.get(pid)?.alive !== true
  }
}

type QueryAnswer = 'ours' | 'unknown' | 'reused' | 'gone'

interface RetireStats {
  platform: string
  reuses: number
  exits: number
  hides: number
  notTried: number
  unconfirmed: number
  retired: number
  survivors: number
  unreadable: number
}

/** The process.kill stand-in for one seed. A signal to a pid outside the table is recorded as not ours before it throws, so a caller that swallows the error still fails I1. */
function killStandIn(w: World, seed: number, rng: SeededRng, killOkP: number): typeof process.kill {
  return ((pid: number, signal?: string | number) => {
    const target = Math.abs(pid)
    if (!w.procs.has(target)) {
      if (signal !== 0 && signal !== undefined) w.signals.push({ pid: target, legit: false, via: pid < 0 ? 'group' : 'pid', clock: w.clock })
      throw new Error(`seed ${seed}: a signal reached a pid that is no fake process: ${pid}`)
    }
    if (signal === 0 || signal === undefined) return true
    // The past-deadline branch sends its group and pid kills back to back, with nothing awaited between them, so the table does not change between two of them.
    if (pid < 0 && rng.bool(0.3)) throw new Error('ESRCH: no such process group')
    if (w.procs.get(target)?.alive !== true) throw new Error('ESRCH: no such process')
    w.signal(target, pid < 0 ? 'group' : 'pid', killOkP)
    return true
  }) as typeof process.kill
}

async function runRetireSeed(seed: number): Promise<RetireStats> {
  const rng = seededRng(seed)
  const w = new World(rng, rng.pick([0, 0.1, 0.3, 0.6]))
  const platform = rng.pick(['linux', 'win32'] as const)
  const deadlineMs = rng.pick([0, 300, 1e12])
  const listFailP = rng.pick([0, 0.05])
  const queryFailP = rng.pick([0, 0.1])
  const killOkP = rng.pick([0, 0.7, 1])
  const jumpP = rng.pick([0, 0.05])
  const nTargets = 1 + rng.int(8)
  for (let i = 0; i < nTargets; i++) w.add(BASE + i, oursLine(), rng.bool(0.2), true)
  const nStrangers = rng.int(4)
  for (let i = 0; i < nStrangers; i++) w.add(BASE + 100 + i, STRANGER_LINE, false, false)
  const startClock = w.clock
  const lastQuery = new Map<number, QueryAnswer>()

  spies.table.mockImplementation(() => {
    w.chaos()
    if (rng.bool(listFailP)) return { reason: 'the process list could not be read' }
    return [...w.procs].filter(([, p]) => p.alive).map(([processId, p]) => ({ processId, parentProcessId: 1, name: 'node', commandLine: p.hidden ? '' : p.line, startTime: startOf(p) }))
  })
  spies.terminate.mockImplementation((pid: number) => {
    const before = w.clock
    w.signals.push({ pid, legit: w.isOurs(pid), via: 'tree', clock: before })
    w.clock += rng.int(200) + (rng.bool(jumpP) ? 1_000_000_000 : 0)
    w.chaos()
    const proc = w.procs.get(pid)
    if (proc?.alive === true && rng.bool(killOkP)) proc.alive = false
    return true
  })
  // Each liveness read moves the fake clock past both grace windows, so no wait is real.
  spies.alive.mockImplementation((pid: number) => {
    w.clock += 60_000
    w.chaos()
    return w.procs.get(pid)?.alive === true
  })
  const queryCommandLine = (pid: number) => {
    w.chaos()
    const proc = w.procs.get(pid)
    if (proc === undefined || !proc.alive) {
      lastQuery.set(pid, 'gone')
      return { status: 'gone' as const }
    }
    if (rng.bool(queryFailP)) {
      lastQuery.set(pid, 'unknown')
      return { status: 'failed' as const }
    }
    const commandLine = proc.hidden ? '' : proc.line
    lastQuery.set(pid, commandLine.trim() === '' ? 'unknown' : commandLine === oursLine() ? 'ours' : 'reused')
    return { status: 'found' as const, commandLine }
  }

  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const now = vi.spyOn(Date, 'now').mockImplementation(() => w.clock)
  const kill = vi.spyOn(process, 'kill').mockImplementation(killStandIn(w, seed, rng, killOkP))
  Object.defineProperty(process, 'platform', { value: platform })
  // The start re-read must never reach the real query: a fixture pid reports its row's start time while alive, null once gone.
  const readStartTime = (pid: number): string | null => {
    const proc = w.procs.get(pid)
    return proc?.alive === true ? startOf(proc) : null
  }
  let report: Awaited<ReturnType<typeof retireStrayResidents>>
  try {
    report = await retireStrayResidents({ kinds: ['worker'], installId: INSTALL_ID, deadlineMs, readStartTime, queryCommandLine })
  } finally {
    Object.defineProperty(process, 'platform', realPlatform!)
    now.mockRestore()
    kill.mockRestore()
  }

  const at = `seed ${seed} (${platform}, deadlineMs ${deadlineMs}, killOkP ${killOkP}, pEvent ${w.pEvent})`
  const buckets: Array<[string, readonly number[]]> = [['retired', report.retired], ['survivors', report.survivors.filter((pid) => !(report.notTried ?? []).includes(pid))], ['notTried', report.notTried ?? []], ['unconfirmed', report.unconfirmed ?? []]]
  const wrongSignals = w.signals.filter((s) => !s.legit).map((s) => `${s.via} signal to pid ${s.pid} at clock ${s.clock}`)
  expect(wrongSignals, `${at} I1: a pid that was not ours at signal time was signalled`).toEqual([])
  const late = w.signals.filter((s) => s.via === 'tree' && s.clock >= startClock + deadlineMs).map((s) => s.pid)
  expect(late, `${at} I3: a tree kill was issued at or after the fake deadline`).toEqual([])
  for (const [name, pids] of buckets) for (const pid of pids) expect(w.targets.has(pid), `${at} I3: ${name} names pid ${pid}, which is no target`).toBe(true)
  const seen = new Map<number, string>()
  for (const [name, pids] of buckets) {
    for (const pid of pids) {
      expect(seen.get(pid), `${at} I3: pid ${pid} is in both ${seen.get(pid)} and ${name}`).toBeUndefined()
      seen.set(pid, name)
    }
  }
  for (const pid of report.retired) expect(w.gone(pid), `${at} I2: pid ${pid} is reported ended but is alive in the fake table`).toBe(true)
  if (report.unreadable === undefined) {
    const signalled = new Set(w.signals.map((s) => s.pid))
    for (const pid of w.targets) {
      const answer = lastQuery.get(pid)
      if (!signalled.has(pid) && answer === 'unknown') expect(seen.get(pid), `${at} I3: pid ${pid} had an unprovable identity and is not unconfirmed`).toBe('unconfirmed')
      if (!signalled.has(pid) && (answer === 'gone' || answer === 'reused')) expect(seen.get(pid), `${at} I3: pid ${pid} was judged ${answer}, so it is neither ended, a survivor nor unconfirmed`).toBeUndefined()
      if (w.touched.has(pid)) continue
      const proc = w.procs.get(pid)!
      if (proc.hidden) expect(seen.get(pid), `${at} I3: pid ${pid} hid its command line all run and is not unconfirmed`).toBe('unconfirmed')
      // A signalled pid that outlives its signal and then meets a failed fresh list is unconfirmed, which the verdict's contract allows.
      else if (answer === undefined || answer === 'ours') expect(signalled.has(pid) ? ['retired', 'survivors', 'unconfirmed'] : ['survivors', 'notTried'], `${at} I3: pid ${pid} was ours all run and has no terminal outcome (${seen.get(pid)})`).toContain(seen.get(pid))
    }
  }
  return { platform, reuses: w.reuses, exits: w.exits, hides: w.hides, notTried: (report.notTried ?? []).length, unconfirmed: (report.unconfirmed ?? []).length, retired: report.retired.length, survivors: report.survivors.length, unreadable: report.unreadable === undefined ? 0 : 1 }
}

type Recheck = 'same' | 'exited' | 'reused' | 'unreadable'

interface TreeStats {
  reuses: number
  exits: number
  killFailed: number
  unreadableRecheck: number
  skippedGone: number
  notOurs: number
  retired: number
  rowsNull: number
}

function runTreeSeed(seed: number): TreeStats {
  const rng = seededRng(seed)
  // The ppid-and-creation-time identity of this path has no hidden command line, so a hide is not one of its events.
  const w = new World(rng, rng.pick([0, 0.1, 0.3, 0.6]), ['reuse', 'exit'])
  const killOkP = rng.pick([0, 0.7, 1])
  const rowsNullP = rng.pick([0, 0.05])
  const recheckFailP = rng.pick([0, 0.15])
  const spawnedAt = 1000
  const exitedAt = 1100
  const nChildren = 1 + rng.int(8)
  for (let i = 0; i < nChildren; i++) w.add(ROOT + 1 + i, oursLine(), false, true, ROOT, spawnedAt - 10 + rng.int(120))
  const nOthers = rng.int(4)
  for (let i = 0; i < nOthers; i++) w.add(ROOT + 100 + i, STRANGER_LINE, false, false, ROOT + 999, spawnedAt + 5)
  const answers = new Map<number, Recheck>()
  let listed: number[][] | null = null
  let rowsNull = 0

  const deps = {
    rows: (): number[][] | null => {
      w.chaos()
      if (rng.bool(rowsNullP)) {
        rowsNull = 1
        listed = null
        return null
      }
      listed = [...w.procs].filter(([, p]) => p.alive).map(([pid, p]) => [pid, p.ppid, p.created]) as number[][]
      return listed
    },
    recheck: (pid: number, root: number, created: number): Recheck => {
      w.chaos()
      const proc = w.procs.get(pid)
      let answer: Recheck
      if (proc === undefined || !proc.alive) answer = 'exited'
      else if (rng.bool(recheckFailP)) answer = 'unreadable'
      else answer = proc.ppid === root && proc.created === created ? 'same' : 'reused'
      answers.set(pid, answer)
      return answer
    },
    kill: (pid: number): { ok: boolean; note?: string } => {
      w.signals.push({ pid, legit: w.isOurs(pid), via: 'tree', clock: w.clock })
      w.clock += rng.int(200)
      w.chaos()
      const proc = w.procs.get(pid)
      if (proc?.alive === true && rng.bool(killOkP)) proc.alive = false
      const ended = w.gone(pid)
      return ended ? { ok: true } : { ok: false, note: `pid ${pid} still running` }
    },
  }
  const { result, outcomes } = killChildrenOfExitedRootOutcomes(ROOT, spawnedAt, exitedAt, deps)

  const at = `seed ${seed} (killOkP ${killOkP}, pEvent ${w.pEvent})`
  const wrongSignals = w.signals.filter((s) => !s.legit).map((s) => `signal to pid ${s.pid}`)
  expect(wrongSignals, `${at} I1: a pid that was not ours at signal time was signalled`).toEqual([])
  if (listed === null) {
    expect([...outcomes.keys()], `${at} I3: outcomes exist though the table could not be read`).toEqual([])
    expect(result.ok, `${at} I3: an unreadable table is reported as a clean run`).toBe(false)
    return { reuses: w.reuses, exits: w.exits, killFailed: 0, unreadableRecheck: 0, skippedGone: 0, notOurs: 0, retired: 0, rowsNull }
  }
  const rows: number[][] = listed
  const expected = rows.filter(([, ppid, created]) => ppid === ROOT && created! >= spawnedAt && created! <= exitedAt).map(([pid]) => pid!)
  expect([...outcomes.keys()].sort(), `${at} I3: the pids with an outcome are not exactly the children in the window`).toEqual(expected.sort())
  const signalled = new Set(w.signals.map((s) => s.pid))
  const stats: TreeStats = { reuses: w.reuses, exits: w.exits, killFailed: 0, unreadableRecheck: 0, skippedGone: 0, notOurs: 0, retired: 0, rowsNull }
  for (const [pid, outcome] of outcomes) {
    if (outcome === 'retired') {
      stats.retired += 1
      expect(w.gone(pid), `${at} I2: pid ${pid} is reported ended but is alive in the fake table`).toBe(true)
    }
    if (signalled.has(pid)) {
      expect(['retired', 'survivor'], `${at} I3: signalled pid ${pid} ended as ${outcome}`).toContain(outcome)
      if (outcome === 'survivor') stats.killFailed += 1
      continue
    }
    const answer = answers.get(pid)
    if (answer === 'unreadable') stats.unreadableRecheck += 1
    if (answer === 'exited') stats.skippedGone += 1
    if (answer === 'reused') stats.notOurs += 1
    const wanted = answer === 'unreadable' ? 'unconfirmed' : answer === 'exited' ? 'skippedGone' : answer === 'reused' ? 'notOurs' : undefined
    expect(wanted, `${at} I3: unsignalled pid ${pid} has no re-read answer to explain its outcome ${outcome}`).toBeDefined()
    expect(outcome, `${at} I3: pid ${pid} re-read as ${answer} must end as ${wanted}`).toBe(wanted)
  }
  const bad = [...outcomes.values()].some((o) => o === 'survivor' || o === 'unconfirmed')
  expect(result.ok, `${at} I3: a run with a survivor or an unprovable pid is reported as clean`).toBe(!bad)
  return stats
}

afterEach(() => {
  vi.restoreAllMocks()
  spies.terminate.mockReset()
  spies.table.mockReset()
  spies.alive.mockReset()
})

describe('seeded_rng', () => {
  it('yields the first five uint32 outputs of seed 1 that a scratch run of the published algorithm gave', () => {
    const rng = seededRng(1)

    expect([rng.u32(), rng.u32(), rng.u32(), rng.u32(), rng.u32()], 'the generator drifted from mulberry32').toEqual([2693262067, 11749833, 2265367787, 4213581821, 4159151403])
  })

  it('runs 200 consecutive seeds', () => {
    expect(SEEDS.length, 'the seed table shrank').toBe(200)
    expect(SEEDS.every((seed, i) => seed === i + 1), 'the seed table is not 1..200').toBe(true)
  })

  it('keeps int, pick and bool in range and refuses an empty choice', () => {
    const rng = seededRng(7)
    const drawn = Array.from({ length: 500 }, () => rng.int(5))

    expect(Math.min(...drawn), 'int went below zero').toBeGreaterThanOrEqual(0)
    expect(Math.max(...drawn), 'int reached n').toBeLessThan(5)
    expect(new Set(drawn).size, 'int never produced some value in range').toBe(5)
    expect(['a', 'b'], 'pick left its array').toContain(rng.pick(['a', 'b']))
    expect([rng.bool(0), rng.bool(1)], 'bool ignored p 0 or p 1').toEqual([false, true])
    expect(() => rng.pick([]), 'pick of nothing did not throw').toThrow(RangeError)
  })
})

describe('retireStrayResidents under seeded interleavings', () => {
  it.each(SEEDS)('seed %i holds I1, I2 and I3', async (seed) => {
    await runRetireSeed(seed)
  })

  it('reaches every injected interleaving across the 200 seeds, so the rows above are not vacuous', async () => {
    const total = { linux: 0, win32: 0, reuses: 0, exits: 0, hides: 0, notTried: 0, unconfirmed: 0, retired: 0, survivors: 0, unreadable: 0 }
    for (const seed of SEEDS) {
      const s = await runRetireSeed(seed)
      total[s.platform as 'linux' | 'win32'] += 1
      for (const key of ['reuses', 'exits', 'hides', 'notTried', 'unconfirmed', 'retired', 'survivors', 'unreadable'] as const) total[key] += s[key]
    }
    for (const [key, count] of Object.entries(total)) expect(count, `no seed produced ${key}`).toBeGreaterThan(0)
  })

  it('records a signal to a pid outside the table before the stand-in throws, so a caller that swallows the error still fails I1', () => {
    // Provenance: HAND-DERIVED from the stand-in's contract (review F17); the absent pid is written from the rule, not read off the code.
    const w = new World(seededRng(1), 0)
    w.add(BASE, oursLine(), false, true)
    const kill = killStandIn(w, 1, seededRng(2), 1)
    expect(() => kill(BASE + 555, 'SIGKILL'), 'the stand-in still refuses the absent pid').toThrow(/no fake process/)
    expect(() => kill(BASE + 556, 0), 'a liveness probe of an absent pid is refused too').toThrow(/no fake process/)
    expect(w.signals.map((s) => [s.pid, s.legit]), 'the absent pid is recorded as a signal that was not ours, the probe is not').toEqual([[BASE + 555, false]])
  })
})

describe('killChildrenOfExitedRootOutcomes under seeded interleavings', () => {
  it.each(SEEDS)('seed %i holds I1, I2 and I3', (seed) => {
    runTreeSeed(seed)
  })

  it('reaches every injected interleaving across the 200 seeds, so the rows above are not vacuous', () => {
    const total: TreeStats = { reuses: 0, exits: 0, killFailed: 0, unreadableRecheck: 0, skippedGone: 0, notOurs: 0, retired: 0, rowsNull: 0 }
    for (const seed of SEEDS) {
      const s = runTreeSeed(seed)
      for (const key of Object.keys(total) as Array<keyof TreeStats>) total[key] += s[key]
    }
    for (const [key, count] of Object.entries(total)) expect(count, `no seed produced ${key}`).toBeGreaterThan(0)
  })
})
