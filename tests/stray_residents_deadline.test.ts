/** retireStrayResidents ends its matches one after another, and on Windows each end is a taskkill of up to resident_process.ts::PROCESS_QUERY_TIMEOUT_MS; one total deadline of that same size stops the loop and reports the rest instead of waiting through hundreds of calls. The real matcher and the real retire loop run; the process table and the kill are replaced, because a pid in the table must be a process this test never started and must never be signalled. The deadline is passed as 0 (already past) or as a bound that cannot pass, so nothing here measures elapsed time. The command-line re-read before each kill is injected (a pid reused since the list is skipped), and the kinds upgrade passes are pinned. Fixtures are HAND-DERIVED: rows in the shape cli_doctor_process.ts::ProcessInfo declares, command lines `node <launcher> --worker-daemon` as resident_process.ts::isResidentOfInstall documents. */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DoctorProcessModule from '../src/cli_doctor_process.js'
import type * as ResidentProcessModule from '../src/resident_process.js'
import type * as WorkerLifecycleModule from '../src/worker_lifecycle.js'

/** Fixtures are HAND-DERIVED: rows in the shape cli_doctor_process.ts::ProcessInfo declares. */
const spies = vi.hoisted(() => ({ terminate: vi.fn((_pid: number, _force: boolean) => true), table: vi.fn(), alive: vi.fn((_pid: number) => false) }))

vi.mock('../src/cli_doctor_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof DoctorProcessModule>()), readAllProcesses: spies.table }))
vi.mock('../src/resident_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof ResidentProcessModule>()), terminateProcessTree: spies.terminate, zombiePids: () => [], queryProcessStartTime: () => START }))
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => ({ ...(await importOriginal<typeof WorkerLifecycleModule>()), pidAlive: (pid: number) => spies.alive(pid) }))

const { daemonEntryScript } = await import('../src/worker_lifecycle.js')
const { UPGRADE_RESIDENT_KINDS, describeRetirement, retireStrayResidents } = await import('../src/stray_residents.js')

/** Above Linux pid_max (4194304) and macOS 99999, so no real process holds one; none is signalled either, since the kill above is replaced. */
const PIDS = [4_200_001, 4_200_002, 4_200_003]

/** Command lines: `node <launcher> --worker-daemon`, as resident_process.ts::isResidentOfInstall documents. */
const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const START = '2026-11-30T10:00:00.0000000+00:00'
const workerLine = (): string => `node ${daemonEntryScript()} --worker-daemon --install-id ${ID}`
const hookServerLine = (): string => `node ${daemonEntryScript()} hook-server run --slot 1 --install-id ${ID}`
const row = (processId: number, commandLine: string) => ({ processId, parentProcessId: 1, name: 'node', commandLine, startTime: START })
const killed = (): number[] => spies.terminate.mock.calls.map((call) => (call as unknown as number[])[0]!)

beforeEach(() => {
  spies.terminate.mockClear()
  spies.alive.mockReturnValue(false)
  spies.table.mockReturnValue(PIDS.map((processId) => row(processId, workerLine())))
})

describe('retireStrayResidents deadline', () => {
  it('signals nobody past the deadline and reports every match it left', async () => {
    const report = await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: 0 })

    expect(spies.terminate).not.toHaveBeenCalled()
    expect(report.notTried).toEqual(PIDS)
    expect(report.survivors).toEqual(PIDS)
    expect(report.retired).toEqual([])
    expect(describeRetirement(report)).toContain(`pid ${PIDS.join(', ')} were left running`)
  })

  it('signals every match when the deadline does not pass', async () => {
    const report = await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: 1e12, readCommandLine: workerLine })

    expect(killed()).toEqual(PIDS)
    expect(report.notTried).toEqual([])
    expect(report.retired).toEqual(PIDS)
  })

  it('does not probe a pid missing from the second list once the deadline has passed', async () => {
    // The first list shows three pids; the second drops the first, which would need a probe to judge.

    // A probe the deadline forbids would be needed to judge it.
    spies.alive.mockClear()
    spies.table.mockReturnValueOnce(PIDS.map((processId) => row(processId, workerLine())))
    spies.table.mockReturnValueOnce(PIDS.slice(1).map((processId) => row(processId, workerLine())))
    const report = await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: 0 })

    expect(spies.alive, 'a pid past the deadline was probed').not.toHaveBeenCalledWith(PIDS[0])
    expect(report.notTried).toEqual(PIDS)
  })
})

describe('retireStrayResidents just before each kill', () => {
  it('skips a pid whose command line no longer matches this install, though the list showed it', async () => {
    // The table says all three are daemons; by the time the loop reaches the second, the OS has given its pid to an unrelated process.
    const lines = new Map<number, string>([[PIDS[0]!, workerLine()], [PIDS[1]!, 'node C:/elsewhere/other.js --worker-daemon'], [PIDS[2]!, workerLine()]])
    const report = await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: 1e12, readCommandLine: (pid) => lines.get(pid) ?? null })

    expect(killed()).toEqual([PIDS[0], PIDS[2]])
    expect(report.retired).toEqual([PIDS[0], PIDS[2]])
  })

  it('skips a pid whose command line can no longer be read', async () => {
    await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: 1e12, readCommandLine: () => null })

    expect(killed()).toEqual([])
  })
})

describe('what upgrade ends', () => {
  it('names both resident kinds, so a hook server of this install is ended as well as a worker', async () => {
    spies.table.mockReturnValue([row(PIDS[0]!, workerLine()), row(PIDS[1]!, hookServerLine()), row(PIDS[2]!, 'node C:/elsewhere/other.js hook-server run')])
    const lines = new Map<number, string>([[PIDS[0]!, workerLine()], [PIDS[1]!, hookServerLine()]])

    await retireStrayResidents({ installId: ID, kinds: UPGRADE_RESIDENT_KINDS, deadlineMs: 1e12, readCommandLine: (pid) => lines.get(pid) ?? null })

    expect(killed()).toEqual([PIDS[0], PIDS[1]])
  })
})

describe('retireStrayResidents second POSIX pass', () => {
  // HAND-DERIVED: no captured output. The POSIX branch is forced by platform; each liveness read moves the fake clock past both grace windows, so nothing waits. process.kill is replaced, so no signal is sent.
  async function retireOnPosix(options: { groupKill?: 'accepted' | 'refused'; deadlineMs?: number; isAlive?: (pid: number) => boolean; clock?: { ms: number }; readStartTime?: (pid: number) => string | null; pidFileWorker?: () => number | null } = {}) {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const clock = options.clock ?? { ms: 0 }
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock.ms)
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid < 0 && options.groupKill === 'refused') throw new Error('ESRCH: no such process group')
      return true
    })
    spies.alive.mockImplementation((pid: number) => {
      clock.ms += 60_000
      return options.isAlive?.(pid) ?? true
    })
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      const report = await retireStrayResidents({ installId: ID, kinds: ['worker'], deadlineMs: options.deadlineMs ?? 1_000, readCommandLine: workerLine, readStartTime: options.readStartTime, pidFileWorker: options.pidFileWorker })
      const secondPassKills = spies.terminate.mock.calls.filter((call) => (call as unknown as unknown[])[1] === true)
      return { report, kills: [...kill.mock.calls], secondPassKills }
    } finally {
      Object.defineProperty(process, 'platform', realPlatform!)
      now.mockRestore()
      kill.mockRestore()
    }
  }

  it('a pid the pid file starts naming during the grace period is not force-killed', async () => {
    const { kills } = await retireOnPosix({ pidFileWorker: () => (spies.terminate.mock.calls.length > 0 ? PIDS[0] : null) })
    expect(kills.map(([pid]) => Math.abs(pid)), 'the worker the pid file names is never signalled in the second pass').not.toContain(PIDS[0])
  })

  it('does not force-end a first pid whose start time changed since its match, though its id still names this install', async () => {
    // HAND-DERIVED: PIDS[0] is reused after its first end: its line keeps this install's id, but its start time is a later one.
    const LATER = '2026-11-30T10:05:00.0000000+00:00'
    const reads = new Map<number, number>()
    const { secondPassKills } = await retireOnPosix({
      deadlineMs: 1e12,
      readStartTime: (pid) => {
        const n = (reads.get(pid) ?? 0) + 1
        reads.set(pid, n)
        return pid === PIDS[0] && n > 1 ? LATER : START
      },
    })

    expect(secondPassKills.map((call) => (call as unknown as number[])[0]), 'a reused pid was force-ended after its start time changed').toEqual([PIDS[1], PIDS[2]])
  })

  it('sends each pid a SIGKILL to its group, and no tree kill, once the total deadline is spent', async () => {
    const { report, kills, secondPassKills } = await retireOnPosix()

    expect(secondPassKills).toEqual([])
    expect(kills).toEqual(PIDS.map((pid) => [-pid, 'SIGKILL']))
    expect(report.survivors).toEqual(PIDS)
  })

  it('sends a pid still alive after SIGTERM a SIGKILL to its group past the deadline, with one pid in the table', async () => {
    // HAND-DERIVED: (a) one matched pid that SIGTERM did not end; the deadline is spent before the second pass starts.
    spies.table.mockReturnValue([row(PIDS[0]!, workerLine())])

    const { kills } = await retireOnPosix()

    expect(kills).toEqual([[-PIDS[0]!, 'SIGKILL']])
  })

  it('signals no later pid whose identity no longer matches once an earlier forced end has waited', async () => {
    // HAND-DERIVED: three matched pids that outlive SIGTERM; the first forced end leaves pid 2 reused by another program, and the deadline is not spent.
    spies.terminate.mockImplementation((pid: number, force: boolean) => {
      if (force && pid === PIDS[0]) spies.table.mockReturnValue(PIDS.map((processId) => row(processId, processId === PIDS[1] ? 'node C:/elsewhere/other.js --worker-daemon' : workerLine())))
      return true
    })
    try {
      const { report, secondPassKills } = await retireOnPosix({ deadlineMs: 1e12 })

      expect(secondPassKills.map((call) => (call as unknown as number[])[0]), 'a reused pid was force-ended after the earlier end waited').toEqual([PIDS[0], PIDS[2]])
      expect(report.survivors, 'a reused pid is listed as a survivor of this install').toEqual([PIDS[0], PIDS[2]])
      expect(report.retired, 'a reused pid is reported as ended').toEqual([])
    } finally {
      spies.terminate.mockImplementation(() => true)
    }
  })

  it('a pid judged another program after an earlier forced end is absent from retired and from the printed text', async () => {
    // HAND-DERIVED: the same three pids as the row above; pid 2 is reused by another program after the first forced end.
    spies.terminate.mockImplementation((pid: number, force: boolean) => {
      if (force && pid === PIDS[0]) spies.table.mockReturnValue(PIDS.map((processId) => row(processId, processId === PIDS[1] ? 'node C:/elsewhere/other.js --worker-daemon' : workerLine())))
      return true
    })
    try {
      const { report } = await retireOnPosix({ deadlineMs: 1e12 })

      expect(report.retired, 'the reused pid was reported as ended').not.toContain(PIDS[1])
      expect(describeRetirement(report) ?? '', 'the reused pid was named in the printed report').not.toContain(String(PIDS[1]))
    } finally {
      spies.terminate.mockImplementation(() => true)
    }
  })

  it('counts a pid gone at re-check as ended, and signals it no more, once an earlier forced end has waited', async () => {
    // HAND-DERIVED: three matched pids that outlive SIGTERM; the first forced end removes pid 2 from the table and makes it gone, while pids 1 and 3 stay alive.
    let gone = false
    spies.terminate.mockImplementation((pid: number, force: boolean) => {
      if (force && pid === PIDS[0]) {
        gone = true
        spies.table.mockReturnValue(PIDS.filter((processId) => processId !== PIDS[1]).map((processId) => row(processId, workerLine())))
      }
      return true
    })
    try {
      const { report, secondPassKills } = await retireOnPosix({ deadlineMs: 1e12, isAlive: (pid) => !(gone && pid === PIDS[1]) })

      expect(secondPassKills.map((call) => (call as unknown as number[])[0]), 'a pid gone at re-check was signalled').toEqual([PIDS[0], PIDS[2]])
      expect(report.retired, 'a pid gone at re-check was not counted as ended').toEqual([PIDS[1]])
    } finally {
      spies.terminate.mockImplementation(() => true)
    }
  })

  it('sends the pid its own SIGKILL when the group SIGKILL throws, past the deadline', async () => {
    // HAND-DERIVED: (b) one matched pid whose group kill is refused (no such group); the pid itself is the fallback.
    spies.table.mockReturnValue([row(PIDS[0]!, workerLine())])

    const { kills } = await retireOnPosix({ groupKill: 'refused' })

    expect(kills).toEqual([[-PIDS[0]!, 'SIGKILL'], [PIDS[0], 'SIGKILL']])
  })

  it('sends no kill to process.ppid past the deadline', async () => {
    // HAND-DERIVED: (c) one matched row whose pid is this process's parent; the tree kill refuses it, so the direct kill must too.
    spies.table.mockReturnValue([row(process.ppid, workerLine())])

    const { kills } = await retireOnPosix()

    expect(kills).toEqual([])
  })

  it('judges a pid reused during the TERM grace as another program: not force-ended, not a survivor', async () => {
    // HAND-DERIVED: three pids; after the TERM wait the OS gives pid 2 to another program.

    // The list read before the forced ends no longer shows it.
    let listReads = 0
    spies.table.mockImplementation(() => {
      listReads += 1
      return PIDS.map((processId) => row(processId, processId === PIDS[1] && listReads > 2 ? 'node C:/elsewhere/other.js --worker-daemon' : workerLine()))
    })
    try {
      const { report, secondPassKills } = await retireOnPosix({ deadlineMs: 1e12 })

      expect(secondPassKills.map((call) => (call as unknown as number[])[0]), 'a pid reused during the TERM grace was force-ended').toEqual([PIDS[0], PIDS[2]])
      expect(report.survivors, 'a pid reused during the TERM grace is listed as a survivor of this install').not.toContain(PIDS[1])
      expect(report.retired, 'a pid reused during the TERM grace is reported as ended').not.toContain(PIDS[1])
    } finally {
      spies.table.mockReturnValue(PIDS.map((processId) => row(processId, workerLine())))
    }
  })

  it('reads no process table and signals no pid past the deadline once an earlier forced end has waited', async () => {
    // HAND-DERIVED: three pids; the first forced end passes the deadline, so later pids go unjudged.

    // The pids after it are neither re-judged nor signalled.
    const clock = { ms: 0 }
    spies.table.mockClear()
    spies.terminate.mockImplementation((pid: number, force: boolean) => {
      if (force && pid === PIDS[0]) clock.ms = 1e13
      return true
    })
    try {
      const { kills } = await retireOnPosix({ deadlineMs: 1e12, clock })

      expect(spies.table.mock.calls.length, 'a process table was read past the deadline').toBe(3)
      expect(kills, 'a pid past the deadline was signalled after an earlier forced end waited').toEqual([])
    } finally {
      spies.terminate.mockImplementation(() => true)
    }
  })
})
