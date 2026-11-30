/** No upgrade: doctor --fix ends own strays (retireStrayResidents via runDoctorRepair, runDoctorAndExit). */
// Kept: pid-file worker, answering hook server. Never signalled: hidden, foreign, unlabelled, other-home lines.
/** PROVENANCE: FORMAT-DERIVED from src/cli_doctor_process.ts::readWindowsProcesses (null CommandLine is ''). */
/** HAND-DERIVED: foreign command lines are synthetic; pids exceed Linux pid_max and macOS 99999. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as ChildProcessModule from 'node:child_process'
import type * as DoctorProcessModule from '../src/cli_doctor_process.js'
import type * as HookClientModule from '../src/hook_client.js'
import type * as ResidentProcessModule from '../src/resident_process.js'
import { runDoctorAndExit, runDoctorRepair } from '../src/cli_doctor.js'
import * as cliUpgrade from '../src/cli_upgrade.js'
import { INSTRUCTION_GATE_BEGIN, INSTRUCTION_GATE_END } from '../src/cli_doctor_guidance.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { serverKeyPath } from '../src/hook_ipc.js'
import { residentDataDir, sameDataDir } from '../src/resident_process.js'
import { daemonEntryScript, workerPidPath } from '../src/worker_lifecycle.js'
import { clearUpdateCheck, seedUpdateCheck } from './helpers/update-check.js'

const spies = vi.hoisted(() => ({
  terminate: vi.fn((_pid: number, _tree: boolean) => true),
  table: vi.fn(),
  query: vi.fn(),
  servers: vi.fn(),
  conclusive: vi.fn((): boolean => true),
  spawn: vi.fn(),
}))

vi.mock('../src/cli_doctor_process.js', async (importOriginal) => ({ ...(await importOriginal<typeof DoctorProcessModule>()), readAllProcesses: spies.table }))
vi.mock('../src/resident_process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ResidentProcessModule>()),
  terminateProcessTree: spies.terminate,
  queryProcessCommandLine: spies.query,
}))
vi.mock('../src/hook_client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HookClientModule>()),
  serverStatuses: spies.servers,
  // Stands in for the slot sweep: `servers` holds the slots that answered, `conclusive` whether every slot settled.
  serverStatusSweep: async (dir?: string) => ({ statuses: await spies.servers(dir), conclusive: spies.conclusive() }),
}))
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof ChildProcessModule>()), spawnSync: spies.spawn }))

const [STRAY, LIVE, HOOK, HIDDEN, FOREIGN, UNRELATED, OTHER_HOME, UNLABELLED] = [4_200_031, 4_200_032, 4_200_033, 4_200_034, 4_200_035, 4_200_036, 4_200_037, 4_200_038]

const entry = daemonEntryScript()
const workerLine = `node ${entry} --worker-daemon`
const hookLine = `node ${entry} hook-server run`
const foreignLine = 'node C:/other-install/dist/token-goat.mjs --worker-daemon'
const row = (processId: number, commandLine: string, name = 'node') => ({ processId, parentProcessId: 1, name, commandLine })
const killed = (): number[] => spies.terminate.mock.calls.map(([pid]) => pid)

let lines: Map<number, string>
let dataHome: string
let userHome: string
let projectRoot: string

beforeEach(() => {
  spies.terminate.mockClear()
  spies.table.mockReset().mockReturnValue([])
  spies.servers.mockReset().mockResolvedValue([])
  spies.conclusive.mockReturnValue(true)
  spies.spawn.mockReset().mockReturnValue({ status: 0, error: undefined })
  lines = new Map<number, string>()
  spies.query.mockReset().mockImplementation((pid: number) => {
    const line = lines.get(pid)
    return line === undefined ? { status: 'gone' } : { status: 'found', commandLine: line }
  })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-strays-data-'))
  userHome = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-strays-home-'))
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-doctor-strays-root-'))
  vi.spyOn(process, 'cwd').mockReturnValue(projectRoot)
  vi.stubEnv('HOME', userHome)
  vi.stubEnv('USERPROFILE', userHome)
  vi.stubEnv('TOKEN_GOAT_EMBEDDINGS_ENABLED', undefined)
  vi.stubEnv('TOKEN_GOAT_OFFLINE', undefined)
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(userHome, '.claude'))
  vi.stubEnv('COPILOT_HOME', path.join(userHome, '.copilot'))
  fs.mkdirSync(path.join(userHome, '.claude'))
  fs.writeFileSync(path.join(userHome, '.claude', 'CLAUDE.md'), `${INSTRUCTION_GATE_BEGIN}\nGate body\n${INSTRUCTION_GATE_END}\n`)
  seedUpdateCheck()
  setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  clearUpdateCheck()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(dataHome, { recursive: true, force: true })
  fs.rmSync(userHome, { recursive: true, force: true })
  fs.rmSync(projectRoot, { recursive: true, force: true })
})

/** The pid-file worker's first command-line query answers `answer`; later queries read the fixture lines. */
function firstLiveQueryAnswers(answer: { status: 'failed' } | { status: 'found'; commandLine: string }): void {
  let liveQueries = 0
  spies.query.mockImplementation((pid: number) => {
    if (pid === LIVE && liveQueries++ === 0) return answer
    const line = lines.get(pid)
    return line === undefined ? { status: 'gone' } : { status: 'found', commandLine: line }
  })
}

describe('doctor --fix without an upgrade', () => {
  it('ends the stray worker and keeps the pid-file worker and the answering hook server', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray), row(LIVE, workerLine), row(HOOK, hookLine)])
    lines.set(STRAY, stray).set(LIVE, workerLine).set(HOOK, hookLine)
    fs.writeFileSync(workerPidPath(dataHome), String(LIVE))
    spies.servers.mockResolvedValue([{ pid: HOOK, slot: 0, version: '0.0.0', startedAt: 1, lastUsedAt: 1, served: 0, errors: 0 }])

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.repairs).toContain(`Ended stray token-goat background process pid ${STRAY}; no pid file or live hook server names it.`)
    expect(result.notices).toContain(`Kept live: worker named by the pid file, pid ${LIVE}.`)
    expect(result.notices).toContain(`Kept live: hook server, pid ${HOOK}.`)
    expect(result.errors).toEqual([])
  })

  it.each(['refused', 'lost'])('keeps a live hook server whose status exchange was %s, and never signals it', async () => {
    const liveHook = `${hookLine} --slot 0 --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(HOOK, liveHook)])
    lines.set(HOOK, liveHook)
    // queryServers drops a slot that answered neither served nor absent, so the server is in no status list.
    spies.servers.mockResolvedValue([])
    spies.conclusive.mockReturnValue(false)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).not.toContain(HOOK)
    expect(result.notices).toContain('Kept hook servers: a slot did not answer its status check, so no hook server was ended; run doctor --fix again.')
    expect(result.errors).toEqual([])
  })

  it('ends no hook server when the server key file is absent, and says nothing about it', async () => {
    const liveHook = `${hookLine} --slot 0 --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(HOOK, liveHook)])
    lines.set(HOOK, liveHook)
    // No key file means the sweep is conclusive with no statuses, yet the hook server is still a candidate.
    spies.servers.mockResolvedValue([])
    expect(fs.existsSync(serverKeyPath(dataHome))).toBe(false)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).not.toContain(HOOK)
    expect(result.notices.some((n) => n.startsWith('Kept hook servers'))).toBe(false)
    expect(result.errors).toEqual([])
  })

  it('never ends another install\'s worker whose data directory continues past a bare word', async () => {
    // Install A's data dir is dataHome; install B's is "<dataHome> --x", which its worker line names unquoted.
    const otherInstall = `${workerLine} --data-dir ${dataHome} --x`
    spies.table.mockReturnValue([row(STRAY, otherInstall)])
    lines.set(STRAY, otherInstall)

    await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).not.toContain(STRAY)
  })

  it('signals no hook server that started during the sweep, even one that wrote its key there', async () => {
    const latePid = 4_200_039
    const late = `${hookLine} --slot 1 --data-dir ${dataHome}`
    spies.table.mockReturnValue([])
    // A server of ours starts during the sweep: it writes its key and joins the process table after doctor read the table.
    spies.servers.mockImplementation(async () => {
      fs.writeFileSync(serverKeyPath(dataHome), 'key')
      spies.table.mockReturnValue([row(latePid, late)])
      lines.set(latePid, late)
      return []
    })

    await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).not.toContain(latePid)
  })

  it('never ends our worker when a flag follows its unquoted data directory, since that line names another directory', async () => {
    const withFlag = `${workerLine} --data-dir ${dataHome} --slot`
    spies.table.mockReturnValue([row(STRAY, withFlag)])
    lines.set(STRAY, withFlag)

    await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).not.toContain(STRAY)
  })

  it('keeps the pid-file worker when its first command-line query fails, and never signals it', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    const liveLine = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray), row(LIVE, liveLine)])
    lines.set(STRAY, stray).set(LIVE, liveLine)
    fs.writeFileSync(workerPidPath(dataHome), String(LIVE))
    firstLiveQueryAnswers({ status: 'failed' })

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.notices).toContain(`Kept live: worker named by the pid file (command line unreadable, kept), pid ${LIVE}.`)
    expect(result.errors).toEqual([])
  })

  it('keeps the pid-file worker when its first command line reads empty, and never signals it', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    const liveLine = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray), row(LIVE, liveLine)])
    lines.set(STRAY, stray).set(LIVE, liveLine)
    fs.writeFileSync(workerPidPath(dataHome), String(LIVE))
    firstLiveQueryAnswers({ status: 'found', commandLine: '' })

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.notices).toContain(`Kept live: worker named by the pid file (command line unreadable, kept), pid ${LIVE}.`)
    expect(result.errors).toEqual([])
  })

  it('leaves a pid whose command line is hidden unconfirmed and never signals it', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray), row(HIDDEN, '', 'node.exe')])
    lines.set(STRAY, stray)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.notices).toContain(`Left unconfirmed: pid ${HIDDEN} may be a token-goat process, but its command line is hidden, unreadable, or names no data directory.`)
    expect(result.errors).toEqual([])
  })

  it('never signals a non-token-goat process or another install resident', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(UNRELATED, '"chrome.exe" --type=renderer', 'chrome.exe'), row(FOREIGN, foreignLine), row(STRAY, stray)])
    lines.set(UNRELATED, 'chrome.exe --type=renderer').set(FOREIGN, foreignLine).set(STRAY, stray)

    await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
  })

  it('never signals a resident of this launcher that serves another home, and leaves an unlabelled one unconfirmed', async () => {
    const otherHome = path.join(userHome, 'other-home')
    const stray = `${workerLine} --data-dir ${dataHome}`
    const otherLine = `${workerLine} --data-dir ${otherHome}`
    spies.table.mockReturnValue([row(STRAY, stray), row(OTHER_HOME, otherLine), row(UNLABELLED, workerLine)])
    lines.set(STRAY, stray).set(OTHER_HOME, otherLine).set(UNLABELLED, workerLine)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.notices).toContain(`Left unconfirmed: pid ${UNLABELLED} may be a token-goat process, but its command line is hidden, unreadable, or names no data directory.`)
  })

  it('runs the retirement once on the upgrade path, inside performUpgrade, and not again from the repair', async () => {
    vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
    seedUpdateCheck('999.0.0')
    spies.table.mockReturnValue([row(STRAY, workerLine)])
    lines.set(STRAY, workerLine)
    // The real performUpgrade runs with its npm install stubbed to fail, so the rest of the upgrade stays out.
    spies.spawn.mockReturnValueOnce({ status: 1, error: undefined })

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(spies.table).toHaveBeenCalledTimes(2)
    expect(spies.spawn).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['install']), expect.anything())
    expect(result.errors.some((e) => e.startsWith('Upgrade to v999.0.0 failed'))).toBe(true)
    expect(result.notices.some((n) => n.startsWith('Kept live'))).toBe(false)
  })

  it('runs the retirement once when doctor --fix finds no npm, since performUpgrade returns before its own retirement', async () => {
    vi.spyOn(cliUpgrade, 'currentUpgradeDecision').mockReturnValue('install')
    vi.spyOn(cliUpgrade, 'performUpgrade').mockResolvedValue({ ok: false, message: 'npm was not found', noNpm: true })
    seedUpdateCheck('999.0.0')
    const stray = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray)])
    lines.set(STRAY, stray)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([STRAY])
    expect(result.errors).toContain('Upgrade to v999.0.0 failed: npm was not found')
  })

  it.each([
    ['names another home', `${workerLine} --data-dir ${path.join(os.tmpdir(), '.tg-other-home')}`],
    ['is empty', ''],
  ])('does not signal a POSIX pid whose command line %s at the re-check', async (_label, reread) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      const stray = `${workerLine} --data-dir ${dataHome}`
      spies.table.mockReturnValue([row(STRAY, stray)])
      lines.set(STRAY, reread)

      await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

      expect(killed()).toEqual([])
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  it.each(['.', '""'])('treats a relative or empty --data-dir value (%s) as unknown and signals nothing', async (value) => {
    const stray = `${workerLine} --data-dir ${value}`
    spies.table.mockReturnValue([row(STRAY, stray)])
    lines.set(STRAY, stray)

    const result = await runDoctorRepair({ dataDir: dataHome, rootDir: projectRoot })

    expect(killed()).toEqual([])
    expect(result.notices).toContain(`Left unconfirmed: pid ${STRAY} may be a token-goat process, but its command line is hidden, unreadable, or names no data directory.`)
  })

  it('signals nothing when doctor runs without --fix', async () => {
    const stray = `${workerLine} --data-dir ${dataHome}`
    spies.table.mockReturnValue([row(STRAY, stray)])
    lines.set(STRAY, stray)

    await runDoctorAndExit({ dataDir: dataHome, rootDir: projectRoot, processes: [] })

    expect(killed()).toEqual([])
  })

  it('reads the data directory a resident names, bare or quoted, and none when it names none', () => {
    expect(residentDataDir(`${workerLine} --data-dir C:/h`)).toBe('C:/h')
    expect(residentDataDir(`${workerLine} --data-dir "C:/My Homes/x"`)).toBe('C:/My Homes/x')
    expect(residentDataDir(workerLine)).toBeNull()
  })

  // Provenance: HAND-DERIVED from src/constants.ts:30 and the unquoted argv POSIX `ps -ww -o args=` prints.
  it('reads an unquoted data directory that holds a space to the end of the line', () => {
    const home = '/Users/a/Library/Application Support/token-goat'
    const other = '/Users/a/Library/Application Support/other'
    expect(residentDataDir(`${workerLine} --data-dir ${home}`)).toBe(home)
    expect(residentDataDir(`${workerLine} --data-dir ${home} --slot 0`)).toBe(`${home} --slot 0`)
    expect(sameDataDir(residentDataDir(`${workerLine} --data-dir ${other}`) ?? '', home)).toBe(false)
  })

  it('reads a flag or a bare word after an unquoted data directory as part of the path, so it is not ours', () => {
    expect(residentDataDir(`${workerLine} --data-dir /home/u/a --x`)).toBe('/home/u/a --x')
    expect(residentDataDir(`${workerLine} --data-dir /home/u/a --claim-worker`)).toBe('/home/u/a --claim-worker')
    expect(residentDataDir(`${workerLine} --data-dir /home/u/a --slot 2`)).toBe('/home/u/a --slot 2')
  })
})

describe('data-directory matching', () => {
  const backslashed = (dir: string): string => dir.split('/').join(String.fromCharCode(92))

  it.runIf(process.platform === 'win32')('treats a Windows data directory as the same home regardless of drive-letter case', () => {
    expect(sameDataDir('C:/X/home', 'c:/x/home')).toBe(true)
  })

  it.runIf(process.platform === 'win32')('treats forward and back slashes in a Windows data directory as the same home', () => {
    expect(sameDataDir('C:/X/home', backslashed('C:/X/home'))).toBe(true)
  })

  it.runIf(process.platform === 'win32')('treats a prefix sibling as another home and a trailing slash as the same one', () => {
    expect(sameDataDir('C:/x', 'C:/x2')).toBe(false)
    expect(sameDataDir('C:/x/', 'C:/x')).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('keeps a POSIX backslash inside a name, so it is not read as a separator', () => {
    expect(sameDataDir('/h/a/b', backslashed('/h/a/b'))).toBe(false)
  })
})
