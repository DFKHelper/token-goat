/** Matching rules for token-goat's resident processes: a stray is recognised by its command line and its launcher script, never by a process name. Fixtures: the daemon argv is FORMAT-DERIVED from src/worker_lifecycle.ts::startDetachedWorker (`[daemonEntryScript(), '--worker-daemon']`) and the hook server's from src/hook_client.ts::startServer (`[launcher, 'hook-server', 'run', '--slot', n]`); the quoted Windows interpreter path is the shape src/cli_doctor_process.ts documents for a real Windows command line; the ps rows are FORMAT-DERIVED from procps `ps -o pid=,ppid=,args=` (right-aligned pid and ppid, then the command line, no header). The must-not-match command lines are HAND-DERIVED from each shape a process list can show that merely contains the launcher path and the flag (a grep, a `sh -c` wrapper, a script argument, a path with the launcher as its tail, a longer flag), computed from the matching rule and not from the matcher; the two /proc/PID/stat lines and the ps row for a zombie are CAPTURE, taken on WSL Ubuntu (procps-ng 4.0.4) from `sh -c 'sleep 0 & exec sleep 4'` (the unreaped `sleep 0`) and from `cat` reading its own stat. */

import type * as ChildProcessModule from 'node:child_process'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { parsePsProcessList } from '../src/cli_doctor_process.js'
import { setWatchdogFiresAt } from '../src/hook_budget.js'
import * as NativeQuery from '../src/native_process_query.js'
import { normalizePath } from '../src/paths.js'
import { classifyPosixPsRun, commandLineOf, hasInstallIdToken, isResidentCommand, isResidentOfInstall, isTokenGoatResidentProcess, ownsInstallId, PROCESS_QUERY_TIMEOUT_MS, processQueryTimeoutMs, queryProcessCommandLine, queryProcessRssBytes, queryProcessStartTime, RESIDENT_MAX_OLD_SPACE_MB, residentKindOf, restoreCallerNodeOptions, statIsZombie, terminateProcessTree, withResidentHeapCap, zombiesInPsRows } from '../src/resident_process.js'
import { WORKER_RSS_RETIRE_BYTES } from '../src/worker.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'

// The native answer is forced away in this file: the PowerShell rows prove the fallback, and a sibling row proves the native branch.
vi.mock('../src/native_process_query.js', async (importOriginal) => ({
  ...(await importOriginal<typeof NativeQuery>()),
  nativeProcessInfo: vi.fn(() => null),
  nativeProcessRows: vi.fn(() => null),
}))

// Every spawnSync file in call order; a scripted answer replaces the next real run.
const spawnLog = vi.hoisted(() => ({
  files: [] as string[],
  timeouts: [] as (number | undefined)[],
  scripted: undefined as ChildProcessModule.SpawnSyncReturns<string> | undefined,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  return {
    ...real,
    spawnSync: (file: string, ...rest: unknown[]) => {
      spawnLog.files.push(file)
      spawnLog.timeouts.push((rest[1] as { timeout?: number } | undefined)?.timeout)
      if (spawnLog.scripted !== undefined) return spawnLog.scripted
      return (real.spawnSync as (...a: unknown[]) => ChildProcessModule.SpawnSyncReturns<string>)(file, ...rest)
    },
  }
})

const ENTRY = process.platform === 'win32' ? 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\token-goat\\dist\\token-goat.mjs' : '/usr/lib/node_modules/token-goat/dist/token-goat.mjs'
const NODE = process.platform === 'win32' ? '"C:\\Program Files\\nodejs\\node.exe"' : '/usr/bin/node'
const WORKER = `${NODE} ${process.platform === 'win32' ? `"${ENTRY}"` : ENTRY} --worker-daemon`
const HOOK_SERVER = `${NODE} ${ENTRY} hook-server run --slot 1`
const HEAP_CAP_OPTION = `--max-old-space-size=${RESIDENT_MAX_OLD_SPACE_MB}`

describe('residentKindOf', () => {
  it('names the worker daemon and the hook server, and nothing else', () => {
    expect(residentKindOf(WORKER)).toBe('worker')
    expect(residentKindOf(HOOK_SERVER)).toBe('hook-server')
    expect(residentKindOf(`${NODE} ${ENTRY} worker status`)).toBeNull()
    expect(residentKindOf(`${NODE} server.js`)).toBeNull()
    expect(isTokenGoatResidentProcess(WORKER)).toBe(true)
    expect(isTokenGoatResidentProcess('')).toBe(false)
  })
})

describe('isResidentOfInstall', () => {
  it('accepts a daemon started from this install and refuses one started from another', () => {
    expect(isResidentOfInstall(WORKER, ENTRY, ['worker'])).toBe(true)
    const other = WORKER.replace('token-goat', 'token-goat-other-install')
    expect(isResidentOfInstall(other, ENTRY, ['worker'])).toBe(false)
  })

  it('refuses a node process that carries the flag but runs another script', () => {
    expect(isResidentOfInstall(`${NODE} /tmp/decoy.js --worker-daemon`, ENTRY, ['worker', 'hook-server'])).toBe(false)
  })

  it('refuses a script whose name only starts with the launcher name', () => {
    expect(isResidentOfInstall(`${NODE} ${ENTRY}.bak --worker-daemon`, ENTRY, ['worker'])).toBe(false)
  })

  it('refuses every command line that only contains the launcher path and the flag', () => {
    const tailOfOtherPath = process.platform === 'win32' ? 'D:/x/' : '/mnt/backup'
    const lines = [
      `grep -- --worker-daemon ${ENTRY}`,
      `sh -c sleep 15 x ${ENTRY} --worker-daemon`,
      `/bin/sh -c ${NODE} ${ENTRY} --worker-daemon`,
      `${NODE} /home/u/tool.js ${ENTRY} --worker-daemon`,
      `${NODE} ${tailOfOtherPath}${ENTRY} --worker-daemon`,
      `${NODE} /var/lib/docker/overlay2/abc/merged${ENTRY} --worker-daemon`,
      `${NODE} ${ENTRY} --worker-daemon-other`,
      `${NODE} ${ENTRY} serve --worker-daemon`,
      `${NODE} ${ENTRY}x --worker-daemon`,
      `${NODE} ${ENTRY} hook-server run-other`,
      `${ENTRY} --worker-daemon`,
    ]
    for (const line of lines) expect(isResidentOfInstall(line, ENTRY, ['worker', 'hook-server']), line).toBe(false)
    expect(residentKindOf(`${NODE} ${ENTRY} --worker-daemon-other`)).toBeNull()
  })

  it('accepts the shapes the launchers really produce', () => {
    expect(isResidentOfInstall(`${process.execPath} ${ENTRY} --worker-daemon`, ENTRY, ['worker'])).toBe(true)
    expect(isResidentOfInstall(`${NODE} ${ENTRY} --worker-daemon --verbose`, ENTRY, ['worker'])).toBe(true)
    expect(isResidentOfInstall(`${NODE} "${ENTRY}" --worker-daemon`, ENTRY, ['worker'])).toBe(true)
    expect(isResidentOfInstall(`${NODE} ${ENTRY} hook-server run --slot 2`, ENTRY, ['hook-server'])).toBe(true)
    expect(isResidentOfInstall(`node ${ENTRY} --worker-daemon`, ENTRY, ['worker'])).toBe(true)
    for (const script of ['/global/token-goat.mjs', '/worktree/token-goat.js', '/copy/cli.js']) {
      expect(isResidentCommand(`${NODE} "${script}" --worker-daemon`, ['worker'])).toBe(true)
    }
    expect(isResidentCommand(`${NODE} /other/token-goat.mjs hook-server run --slot 2`, ['hook-server'])).toBe(true)
    expect(isResidentCommand(`${NODE} /other/arbitrary.js --worker-daemon`, ['worker'])).toBe(false)
    expect(isResidentCommand(`${NODE} /other/token-goat.mjs --help --worker-daemon`, ['worker'])).toBe(false)
    expect(isResidentCommand(`grep -- --worker-daemon /other/token-goat.mjs`, ['worker'])).toBe(false)
    expect(isResidentCommand(`sh -c "${NODE} /other/token-goat.mjs --worker-daemon"`, ['worker'])).toBe(false)
  })

  it('honours the kinds asked for', () => {
    expect(isResidentOfInstall(HOOK_SERVER, ENTRY, ['worker'])).toBe(false)
    expect(isResidentOfInstall(HOOK_SERVER, ENTRY, ['hook-server'])).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')('reads a Windows command line whatever its slashes and case', () => {
    expect(isResidentOfInstall(normalizePath(WORKER).toLowerCase(), ENTRY, ['worker'])).toBe(true)
  })
})

// FORMAT-DERIVED: macOS and Linux `ps -o args=` print the arguments joined by single spaces with no quotes (ps(1)), so a launcher under a folder with a space reads as several words; the argv is startDetachedWorker's, [entry, '--worker-daemon', ...]. No real macOS capture exists on this host.
describe('a launcher path with a space on a process line without quotes', () => {
  const PS_NODE = '/usr/local/bin/node'
  const SPACED = '/Users/jo smith/.npm/lib/node_modules/token-goat/dist/token-goat.mjs'

  it.each(['darwin', 'linux'] as const)('isResidentCommand reads the whole launcher on %s', (platform) => {
    expect(isResidentCommand(`${PS_NODE} ${SPACED} --worker-daemon`, ['worker'], platform)).toBe(true)
    expect(isResidentCommand(`${PS_NODE} ${SPACED} hook-server run --slot 2`, ['hook-server'], platform)).toBe(true)
  })

  it.each(['darwin', 'linux'] as const)('isResidentCommand still refuses a line that only holds the flag on %s', (platform) => {
    expect(isResidentCommand(`${PS_NODE} /Users/jo smith/tool.js --worker-daemon`, ['worker'], platform)).toBe(false)
    expect(isResidentCommand(`${PS_NODE} /Users/jo smith/token-goat.mjs --help --worker-daemon`, ['worker'], platform)).toBe(false)
    expect(isResidentCommand(`grep -- --worker-daemon ${SPACED}`, ['worker'], platform)).toBe(false)
    expect(isResidentCommand(`${PS_NODE} ${SPACED} --worker-daemon`, ['hook-server'], platform)).toBe(false)
  })

  // Provenance: HAND-DERIVED. The lines are written from the shape `ps -o args=` prints (unquoted arguments joined by single spaces); no capture of a wrapper run exists on this host.
  it.each(['darwin', 'linux'] as const)('isResidentCommand refuses another script that only carries our launcher as an argument on %s', (platform) => {
    expect(isResidentCommand(`${PS_NODE} /x/other.js /y/token-goat.mjs --worker-daemon`, ['worker'], platform)).toBe(false)
    expect(isResidentCommand(`${PS_NODE} /x/wrap.mjs /y/token-goat.mjs hook-server run --slot 1`, ['hook-server'], platform)).toBe(false)
    expect(isResidentCommand(`${PS_NODE} /x/run.cjs /Users/jo smith/token-goat.mjs --worker-daemon`, ['worker'], platform)).toBe(false)
    expect(isResidentCommand(`${PS_NODE} /Users/a/Library/Application Support/tg/token-goat.mjs --worker-daemon`, ['worker'], platform)).toBe(true)
  })

  it('isResidentCommand reads a Windows line as before: an unquoted launcher ends at its first space', () => {
    expect(isResidentCommand(`${PS_NODE} C:\\Users\\jo smith\\token-goat.mjs --worker-daemon`, ['worker'], 'win32')).toBe(false)
  })

  it('isResidentOfInstall knows this install when the line spells its launcher another way', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg launcher space-'))
    try {
      fs.mkdirSync(path.join(dir, 'sub'))
      const real = path.join(dir, 'token-goat.mjs')
      fs.writeFileSync(real, '')
      // A string join: path.join would fold the `..` away and the line would spell the launcher exactly as the install does.
      const spelled = `${dir}/sub/../token-goat.mjs`
      expect(isResidentOfInstall(`${PS_NODE} ${spelled} --worker-daemon`, real, ['worker'], 'darwin')).toBe(true)
      fs.writeFileSync(path.join(dir, 'other.mjs'), '')
      expect(isResidentOfInstall(`${PS_NODE} ${path.join(dir, 'other.mjs')} --worker-daemon`, real, ['worker'], 'darwin')).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ownsInstallId and hasInstallIdToken read the id with a spaced folder around it', () => {
    const id = '0123456789abcdef0123456789abcdef'
    const line = `${PS_NODE} ${SPACED} --worker-daemon --install-id ${id} --data-dir /Users/jo/Library/Application Support/token-goat`
    expect(ownsInstallId(line, id)).toBe(true)
    expect(ownsInstallId(line, 'fedcba9876543210fedcba9876543210')).toBe(false)
    expect(hasInstallIdToken(line)).toBe(true)
  })
})

describe('resident heap cap', () => {
  it('keeps the V8 heap cap at 640 MiB and below the worker RSS ceiling', () => {
    expect(RESIDENT_MAX_OLD_SPACE_MB).toBe(640)
    expect(RESIDENT_MAX_OLD_SPACE_MB).toBeLessThan(WORKER_RSS_RETIRE_BYTES / (1024 * 1024))
  })

  it('adds a startup cap without changing argv[1] or the caller environment', () => {
    const original: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: '--trace-warnings',
    }
    const capped = withResidentHeapCap(original)

    expect(capped['NODE_OPTIONS']).toBe(`--trace-warnings ${HEAP_CAP_OPTION}`)
    expect(capped['TG_SYNTHETIC_HEAP_CAP']).toBe('1')
    expect(capped['TG_ORIG_NODE_OPTIONS']).toBe('--trace-warnings')
    expect(original['NODE_OPTIONS']).toBe('--trace-warnings')
    expect(isResidentOfInstall(WORKER, ENTRY, ['worker'])).toBe(true)
  })

  it.each([
    ['--max-old-space-size=4096 --trace-warnings', `${HEAP_CAP_OPTION} --trace-warnings`],
    ['--trace-warnings --max-old-space-size 4096', `--trace-warnings ${HEAP_CAP_OPTION}`],
    ['--max-old-space-size=1024 --trace-warnings', `${HEAP_CAP_OPTION} --trace-warnings`],
  ])('bounds inherited V8 heap settings and preserves other options (%s)', (nodeOptions, expected) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: nodeOptions }
    const capped = withResidentHeapCap(env)

    expect(capped['NODE_OPTIONS']).toBe(expected)
    expect(env['NODE_OPTIONS']).toBe(nodeOptions)
  })

  it('canonicalizes mixed-case Node_Options and enforces the cap in a real Node child', () => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'node_options') delete env[key]
    }
    env['Node_Options'] = '--max-old-space-size=4096 --trace-warnings'
    const capped = withResidentHeapCap({ Node_Options: '--trace-warnings' })
    const childEnv = withResidentHeapCap(env)

    expect(capped['NODE_OPTIONS']).toBe(`--trace-warnings ${HEAP_CAP_OPTION}`)
    expect(capped['Node_Options']).toBeUndefined()
    expect(childEnv['NODE_OPTIONS']).toBe(`${HEAP_CAP_OPTION} --trace-warnings`)
    expect(childEnv['Node_Options']).toBeUndefined()

    const child = spawnSync(process.execPath, ['-e', `
      const { getHeapStatistics } = require('node:v8')
      process.stdout.write(JSON.stringify({
        options: process.env.NODE_OPTIONS,
        heapLimit: getHeapStatistics().heap_size_limit,
      }))
    `], { env: childEnv, encoding: 'utf8', timeout: 10_000 })
    expect(child.error).toBeUndefined()
    expect(child.status).toBe(0)
    const result = JSON.parse(child.stdout) as { options: string; heapLimit: number }
    expect(result.options).toBe(`${HEAP_CAP_OPTION} --trace-warnings`)
    expect(result.heapLimit).toBeLessThan(2_500_000_000)
  })

  it('restores caller NODE_OPTIONS and clears synthetic markers', () => {
    const callerOptions = `${process.env['NODE_OPTIONS'] ?? ''} --trace-warnings`.trim()
    const env = withResidentHeapCap({ ...process.env, NODE_OPTIONS: callerOptions })
    restoreCallerNodeOptions(env)

    expect(env['NODE_OPTIONS']).toBe(callerOptions)
    expect(env['TG_SYNTHETIC_HEAP_CAP']).toBeUndefined()
    expect(env['TG_ORIG_NODE_OPTIONS']).toBeUndefined()
  })

  it('deletes the synthetic NODE_OPTIONS when the caller had none', () => {
    const env = withResidentHeapCap({})
    restoreCallerNodeOptions(env)

    expect(env['NODE_OPTIONS']).toBeUndefined()
    expect(env['TG_SYNTHETIC_HEAP_CAP']).toBeUndefined()
  })
})

describe('isResidentOfInstall realpath fallback', () => {
  it('matches an install reached through a symlink or junction and rejects another existing file', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-resident-link-'))
    try {
      const canonicalDir = path.join(scratch, 'canonical')
      fs.mkdirSync(canonicalDir)
      const canonicalEntry = path.join(canonicalDir, 'token-goat.mjs')
      fs.writeFileSync(canonicalEntry, '')
      const linkedDir = path.join(scratch, 'linked')
      fs.symlinkSync(canonicalDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir')
      const linkedEntry = path.join(linkedDir, 'token-goat.mjs')
      const scriptArguments = [`"${linkedEntry}"`, `'${linkedEntry}'`]
      if (!/\s/.test(linkedEntry)) scriptArguments.push(linkedEntry)
      for (const scriptArgument of scriptArguments) {
        expect(isResidentOfInstall(`${NODE} ${scriptArgument} --worker-daemon`, canonicalEntry, ['worker'])).toBe(true)
      }

      const differentEntry = path.join(scratch, 'different.mjs')
      fs.writeFileSync(differentEntry, '')
      expect(isResidentOfInstall(`${NODE} "${linkedEntry}" --worker-daemon`, differentEntry, ['worker'])).toBe(false)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('command-line query states', () => {
  // Provenance: HAND-DERIVED. The ps exit codes and stderr texts are the ones classifyPosixPsRun's doc comment names (procps and macOS adv_cmds-237 ps.c); the platform argument is passed explicitly, so every branch runs on every host.
  const noKernelAnswer = (): boolean => false
  it('classifies a POSIX ps run: exit 0 is found, an empty exit 1 is gone, and any other run is failed', () => {
    expect(classifyPosixPsRun({ status: 0, stdout: 'node x.js', stderr: '' }, 'linux', noKernelAnswer)).toEqual({ status: 'found', commandLine: 'node x.js' })
    expect(classifyPosixPsRun({ status: 1, stdout: '', stderr: '' }, 'linux', noKernelAnswer)).toEqual({ status: 'gone' })
    expect(classifyPosixPsRun({ status: 1, stdout: '', stderr: 'ps: process id too large: 99999999' }, 'darwin', noKernelAnswer)).toEqual({ status: 'failed' })
    expect(classifyPosixPsRun({ status: 1, stdout: '', stderr: 'ps: process id too large: 99999999' }, 'darwin', () => true)).toEqual({ status: 'gone' })
    expect(classifyPosixPsRun({ status: 2, stdout: '', stderr: 'ps: bad option' }, 'linux', noKernelAnswer)).toEqual({ status: 'failed' })
    expect(classifyPosixPsRun({ status: null, stdout: '', stderr: '' }, 'linux', noKernelAnswer)).toEqual({ status: 'failed' })
  })

  it('reads a process that exited and was reaped as gone, not failed', () => {
    const done = spawnSync(process.execPath, ['-e', '0'])
    expect(queryProcessCommandLine(done.pid ?? 0)).toEqual({ status: 'gone' })
  })

  it('folds only a found, non-empty line to a string, and every other state to null', () => {
    expect(commandLineOf({ status: 'found', commandLine: 'node x.js' })).toBe('node x.js')
    expect(commandLineOf({ status: 'found', commandLine: '' })).toBeNull()
    expect(commandLineOf({ status: 'gone' })).toBeNull()
    expect(commandLineOf({ status: 'failed' })).toBeNull()
  })
})

describe('kill decision per query state', () => {
  // Provenance: HAND-DERIVED. The failed state is stood in for by the readCommandLine seam returning null, the seam's documented meaning (the query failed); the gone state is a real exited child, and the live state a real sleeper. Each signal would reach a real process, so a missed kill is checked by the sleeper staying alive.
  it('leaves a gone process alone and returns false without probing', () => {
    const done = spawnSync(process.execPath, ['-e', '0'])
    expect(killIfCommandLine(done.pid ?? 0, () => true)).toBe(false)
  })

  it('throws, and leaves a live process unsignalled, when its query failed', async () => {
    const live = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore', windowsHide: true })
    const exited = once(live, 'exit')
    try {
      const pid = live.pid ?? 0
      expect(() => killIfCommandLine(pid, () => true, { readCommandLine: () => null })).toThrow(`pid ${pid}: its command line could not be read`)
      expect(live.signalCode).toBeNull()
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      live.kill()
      await exited
    }
  })

  it('returns false, signalling nothing, when its query failed on a process that has since exited', () => {
    const done = spawnSync(process.execPath, ['-e', '0'])
    expect(killIfCommandLine(done.pid ?? 0, () => true, { readCommandLine: () => null })).toBe(false)
  })
})

describe('queryProcessCommandLine', () => {
  // Provenance: HAND-DERIVED. This process is alive and its pid is known to the system; 2147483646 is above any pid either platform assigns, so no process holds it.
  it('tells a live process from one that does not exist, instead of folding both into null', () => {
    const own = queryProcessCommandLine(process.pid)
    expect(own.status).toBe('found')
    expect(own.status === 'found' ? own.commandLine.toLowerCase() : '').toContain('node')
    expect(queryProcessCommandLine(2147483646)).toEqual({ status: 'gone' })
    expect(queryProcessCommandLine(0)).toEqual({ status: 'gone' })
  })

  // Provenance: CAPTURE of the failure, HAND-DERIVED launcher. The code points are U+00E9 and U+4E2D, which OEM code page 437 cannot hold (é is 0x82 there, 中 has no byte and becomes 0x3F); the unfixed query on Windows PowerShell 5.1.26100 (powershell.exe, console code page 437) returned the bytes 82 3f for them and a line that did not contain the launcher, and the same script with a UTF-8 OutputEncoding returned c3 a9 e4 b8 ad (run 2026-10-18 as: powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference = 'Stop'; $id = <pid of a node launcher under that path>; $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); 'found:' + $p.CommandLine", with and without the prefix [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; then the stdout bytes after the launcher directory's name prefix were hexed). The child ends when its stdin closes, and its temp dir is removed after it exits.
  it.skipIf(process.platform !== 'win32')('returns a launcher path with characters outside the OEM code page whole', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tg-oem-${String.fromCodePoint(0xe9, 0x4e2d)}-`))
    const launcher = path.join(dir, 'launcher.js')
    fs.writeFileSync(launcher, 'process.stdin.on("end", () => process.exit(0)); process.stdin.resume()\n')
    const child = spawn(process.execPath, [launcher, '--worker-daemon'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    child.stdin.on('error', () => undefined)
    try {
      const answer = queryProcessCommandLine(child.pid ?? 0)
      expect(answer.status).toBe('found')
      expect(answer.status === 'found' ? answer.commandLine : '').toContain(launcher)
    } finally {
      const exited = once(child, 'exit')
      child.stdin.end()
      child.kill()
      await exited
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the Windows lookups share one limit between tg-hook and PowerShell', () => {
  let clockMs = 0
  let savedPlatform: PropertyDescriptor | undefined

  // A PowerShell answer as the spawn mock returns it: a zero exit with this stdout.
  const scripted = (stdout: string): ChildProcessModule.SpawnSyncReturns<string> => ({
    pid: 1,
    output: [null, stdout, ''],
    stdout,
    stderr: '',
    status: 0,
    signal: null,
  })

  beforeEach(() => {
    clockMs = 0
    savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(performance, 'now').mockImplementation(() => clockMs)
    vi.mocked(NativeQuery.nativeProcessInfo).mockClear()
    spawnLog.files.length = 0
    spawnLog.timeouts.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
    spawnLog.scripted = undefined
    if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
  })

  // The tg-hook ask takes 4 s on the clock and gives no answer, so PowerShell gets the 11 s left.
  it('asks tg-hook with half the limit, and PowerShell with what its ask left', () => {
    vi.mocked(NativeQuery.nativeProcessInfo).mockImplementationOnce(() => {
      clockMs += 4_000
      return null
    })
    spawnLog.scripted = scripted('2026-01-02T03:04:05.0000000Z')
    expect(queryProcessStartTime(process.pid)).toBe('2026-01-02T03:04:05.0000000Z')
    expect(vi.mocked(NativeQuery.nativeProcessInfo).mock.calls[0]?.[1]).toBe(5_000)
    expect(spawnLog.timeouts).toEqual([11_000])
  })

  it('keeps PowerShell at 1 ms when tg-hook used up the whole limit', () => {
    vi.mocked(NativeQuery.nativeProcessInfo).mockImplementationOnce(() => {
      clockMs += 20_000
      return null
    })
    spawnLog.scripted = scripted('2026-01-02T03:04:05.0000000Z')
    queryProcessStartTime(process.pid)
    expect(spawnLog.timeouts).toEqual([1])
  })

  it('the command-line and memory lookups split the limit the same way', () => {
    vi.mocked(NativeQuery.nativeProcessInfo)
      .mockImplementationOnce(() => {
        clockMs += 4_000
        return null
      })
      .mockImplementationOnce(() => {
        clockMs += 4_000
        return null
      })
    spawnLog.scripted = scripted('found:node --probe')
    expect(queryProcessCommandLine(process.pid)).toEqual({ status: 'found', commandLine: 'node --probe' })
    spawnLog.scripted = scripted('4096')
    expect(queryProcessRssBytes(process.pid)).toBe(4096)
    expect(spawnLog.timeouts).toEqual([11_000, 11_000])
  })

  it('zero memory in use is an answer on both paths', () => {
    vi.mocked(NativeQuery.nativeProcessInfo).mockReturnValueOnce({ status: 'found', commandLine: '', createdIso: '2026-01-02T03:04:05.0000000Z', rssBytes: 0 })
    expect(queryProcessRssBytes(process.pid)).toBe(0)
    expect(spawnLog.files).toEqual([])
    spawnLog.scripted = scripted('0')
    expect(queryProcessRssBytes(process.pid)).toBe(0)
  })
})

describe('processQueryTimeoutMs', () => {
  afterEach(() => {
    setWatchdogFiresAt(undefined)
    vi.useRealTimers()
  })

  // The budget is the watchdog's instant less its 1 s reply reserve: 3 s away leaves 2 s.
  it('is the full bound outside a hook, capped by a hook budget, and 1 (never 0) once the budget is spent', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2030-01-01T00:00:00Z'))
    const now = Date.now()
    expect(processQueryTimeoutMs()).toBe(PROCESS_QUERY_TIMEOUT_MS)
    setWatchdogFiresAt(now + 3000)
    expect(processQueryTimeoutMs()).toBe(2000)
    setWatchdogFiresAt(now - 1000)
    expect(processQueryTimeoutMs()).toBe(1)
  })
})

describe('asks the kernel before starting PowerShell on Windows', () => {
  beforeEach(() => {
    spawnLog.files.length = 0
    spawnLog.scripted = undefined
  })

  // Provenance: HAND-DERIVED. pid 4 stands in for a process the probe may not open (EPERM stubbed).
  const PERMISSION_PID = 4
  // Provenance: HAND-DERIVED stand-ins; these rows prove the query runs, not the PowerShell output format.
  const answer = (stdout: string): ChildProcessModule.SpawnSyncReturns<string> => ({
    pid: 1,
    output: [null, stdout, ''],
    stdout,
    stderr: '',
    status: 0,
    signal: null,
  })
  afterEach(() => {
    spawnLog.scripted = undefined
    spawnLog.files.length = 0
  })
  // Spawns a child that has exited and been reaped, then forgets that spawn from the log.
  const exitedPid = (): number => {
    const done = spawnSync(process.execPath, ['-e', '0'])
    spawnLog.files.length = 0
    expect(done.pid).toBeGreaterThan(0)
    return done.pid
  }
  // Stands in for every signal, so no real process can be signalled; the rows probe only this pid.
  const refuseProbe = (pid: number) => vi.spyOn(process, 'kill').mockImplementation((target) => {
    expect(target).toBe(pid)
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  })

  it.skipIf(process.platform !== 'win32')('reads an exited pid as gone without starting PowerShell', () => {
    expect(queryProcessCommandLine(exitedPid())).toEqual({ status: 'gone' })
    expect(spawnLog.files).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('reads an exited pid as no start time without starting PowerShell', () => {
    expect(queryProcessStartTime(exitedPid())).toBeNull()
    expect(spawnLog.files).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('reads an exited pid as no RSS without starting PowerShell', () => {
    expect(queryProcessRssBytes(exitedPid())).toBeNull()
    expect(spawnLog.files).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('still runs the command-line query for a live pid', () => {
    spawnLog.scripted = answer('found:node --probe')
    expect(queryProcessCommandLine(process.pid)).toEqual({ status: 'found', commandLine: 'node --probe' })
    expect(spawnLog.files).toHaveLength(1)
  })

  it.skipIf(process.platform !== 'win32')('answers a live pid from the native tg-hook without starting PowerShell', () => {
    vi.mocked(NativeQuery.nativeProcessInfo).mockReturnValueOnce({ status: 'found', commandLine: 'node --native', createdIso: '2026-01-02T03:04:05.0000000Z', rssBytes: 4096 })
    expect(queryProcessCommandLine(process.pid)).toEqual({ status: 'found', commandLine: 'node --native' })
    expect(spawnLog.files).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('still runs the start-time query for a live pid', () => {
    spawnLog.scripted = answer('2026-01-02T03:04:05.0000000Z')
    expect(queryProcessStartTime(process.pid)).toBe('2026-01-02T03:04:05.0000000Z')
    expect(spawnLog.files).toHaveLength(1)
  })

  it.skipIf(process.platform !== 'win32')('still runs the RSS query for a live pid', () => {
    spawnLog.scripted = answer('4096')
    expect(queryProcessRssBytes(process.pid)).toBe(4096)
    expect(spawnLog.files).toHaveLength(1)
  })

  it.skipIf(process.platform !== 'win32')('goes on to the command-line query on EPERM, never reads the pid as gone', () => {
    const spy = refuseProbe(PERMISSION_PID)
    spawnLog.scripted = answer('found:node --probe')
    try {
      expect(queryProcessCommandLine(PERMISSION_PID)).toEqual({ status: 'found', commandLine: 'node --probe' })
      expect(spawnLog.files).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it.skipIf(process.platform !== 'win32')('goes on to the start-time query on EPERM, never reads the pid as gone', () => {
    const spy = refuseProbe(PERMISSION_PID)
    spawnLog.scripted = answer('2026-01-02T03:04:05.0000000Z')
    try {
      expect(queryProcessStartTime(PERMISSION_PID)).toBe('2026-01-02T03:04:05.0000000Z')
      expect(spawnLog.files).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it.skipIf(process.platform !== 'win32')('goes on to the RSS query on EPERM, never reads the pid as gone', () => {
    const spy = refuseProbe(PERMISSION_PID)
    spawnLog.scripted = answer('4096')
    try {
      expect(queryProcessRssBytes(PERMISSION_PID)).toBe(4096)
      expect(spawnLog.files).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('terminateProcessTree', () => {
  it('signals nothing for pid 0, pid 1, this process or its parent', () => {
    for (const pid of [0, 1, -1, process.pid, process.ppid]) expect(terminateProcessTree(pid, true), String(pid)).toBe(false)
  })
})

describe('zombie detection', () => {
  it('reads the state letter after the last parenthesis of a /proc stat line', () => {
    const zombie = '772 (sleep) Z 768 497 497 34816 497 4227084 107 0 0 0 0 0 0 0 20 0 1 0 16132 0 0 18446744073709551615 0 0 0 0 0 0 0 6 0 1 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0'
    const running = '804 (cat) R 497 497 497 34816 497 4194304 79 0 0 0 0 0 0 0 20 0 1 0 16232 3362816 432 18446744073709551615 98649814609920'
    expect(statIsZombie(zombie)).toBe(true)
    expect(statIsZombie(running)).toBe(false)
    expect(statIsZombie('900 (a) Z b) S 1 1')).toBe(false)
    expect(statIsZombie('')).toBe(false)
  })

  it('reads zombies out of ps rows', () => {
    expect(zombiesInPsRows('    772 Z+\n    773 S\n  9001 Ss+\n')).toEqual([772])
    expect(zombiesInPsRows('')).toEqual([])
  })
})

describe('parsePsProcessList', () => {
  it('reads pid, parent pid and the whole command line of each row', () => {
    // Provenance: FORMAT-DERIVED from `ps -o pid=,ppid=,lstart=,args=` (procps-ng man); HAND-DERIVED rows.
    const rows = parsePsProcessList(['    1     0 Mon Nov  2 09:00:00 2026 /sbin/init splash', '12345   987 Mon Nov 30 10:00:00 2026 node /opt/token-goat/dist/token-goat.mjs --worker-daemon', '', 'garbage line'].join('\n'))
    expect(rows).toEqual([
      { processId: 1, parentProcessId: 0, name: 'init', commandLine: '/sbin/init splash', startTime: 'Mon Nov  2 09:00:00 2026' },
      { processId: 12345, parentProcessId: 987, name: 'node', commandLine: 'node /opt/token-goat/dist/token-goat.mjs --worker-daemon', startTime: 'Mon Nov 30 10:00:00 2026' },
    ])
  })
})
