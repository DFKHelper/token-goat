import type * as ChildProcessModule from 'node:child_process'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import * as NodeFs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Loads the settings, whose module registers the lookup policy the opt-out rows below read through.
import '../src/config.js'
import { configPath } from '../src/constants.js'
import { windowsProcessRows } from '../src/process_tree.js'
import { nativeProcessInfo, nativeProcessRows } from '../src/native_process_query.js'
import { clearModuleCaches } from '../src/reset.js'
import { windowsPowerShellPath } from '../src/windows_powershell.js'

vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof ChildProcessModule>()), spawnSync: vi.fn() }))

// Only the packaged binary's presence is faked; every other path is the real file system.
const present = vi.hoisted(() => ({ binary: true }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return { ...actual, existsSync: (p: NodeFs.PathLike) => (String(p).endsWith('tg-hook.exe') ? present.binary : actual.existsSync(p)) }
})

// The binary the module resolves: dist/native/<platform>-<arch>/tg-hook.exe beside the bundle dist/token-goat.mjs.
const BIN = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist'), 'native', `win32-${process.arch}`, 'tg-hook.exe')
const spawned = vi.mocked(spawnSync)

let savedPlatform: PropertyDescriptor | undefined
let savedLookups: string | undefined

// The clock is pinned: an unusable tg-hook is skipped for a window of monotonic time.
let clockMs = 0

beforeEach(() => {
  savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  clearModuleCaches()
  spawned.mockReset()
  present.binary = true
  clockMs = 0
  // isolate-home sets TOKEN_GOAT_NATIVE_HOOKS=0 for the suite; these rows test the shipping default, so it is unset here.
  vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '')
  // The suite's TG_NATIVE_LOOKUPS=1 would answer before the settings do, so it is removed: every row reads the settings.
  savedLookups = process.env['TG_NATIVE_LOOKUPS']
  delete process.env['TG_NATIVE_LOOKUPS']
  vi.spyOn(performance, 'now').mockImplementation(() => clockMs)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
  if (savedLookups === undefined) delete process.env['TG_NATIVE_LOOKUPS']
  else process.env['TG_NATIVE_LOOKUPS'] = savedLookups
})

function exitWith(status: number, stdout = '', stderr = ''): SpawnSyncReturns<string> {
  return { pid: 1, output: [], status, signal: null, stdout, stderr }
}

function failedWith(error: Error): SpawnSyncReturns<string> {
  return { pid: 0, output: [], status: null, signal: 'SIGKILL', stdout: '', stderr: '', error }
}

// Provenance: FORMAT-DERIVED (native/tg-hook/src/proc_query.rs rows_text: a header, one `pid ppid createdMs` row per process, then `end <count>`)
const ROWS_HEADER = 'tg-process-rows-v1\n'
const TWO_ROWS = `${ROWS_HEADER}100 4 1700000000123\n200 100 1700000001000\nend 2\n`

// Provenance: FORMAT-DERIVED (native/tg-hook/src/main.rs:57 usage text, the stderr of a tg-hook that does not know the mode it was given)
const USAGE = 'usage: tg-hook --harness NAME --event EVENT --entry PATH [--script-dir DIR] -- COMMAND [ARG...]\n'

// Provenance: FORMAT-DERIVED (native/tg-hook/src/proc_query.rs found_line and gone_line: one JSON object with v, pid, status and, when found, commandLine, createdIso, rssBytes)
const FOUND_7 = '{"v":1,"pid":7,"status":"found","commandLine":"node tg é","createdIso":"2027-01-01T00:00:00.1234560Z","rssBytes":4096}\n'
const GONE_7 = '{"v":1,"pid":7,"status":"gone"}\n'
const GONE_8 = '{"v":1,"pid":8,"status":"gone"}\n'

describe('nativeProcessRows reads the packaged tg-hook listing', () => {
  it('reads a whole listing into rows', () => {
    spawned.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    expect(nativeProcessRows(60_000)).toEqual([
      { pid: 100, ppid: 4, createdMs: 1700000000123 },
      { pid: 200, ppid: 100, createdMs: 1700000001000 },
    ])
    expect(spawned).toHaveBeenCalledWith(BIN, ['--process-rows-v1'], expect.objectContaining({ windowsHide: true, killSignal: 'SIGKILL' }))
  })

  it('asks with a timeout no longer than the caller allows', () => {
    spawned.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    nativeProcessRows(1_000)
    expect(spawned).toHaveBeenCalledWith(BIN, ['--process-rows-v1'], expect.objectContaining({ timeout: 1_000 }))
  })

  it('never waits longer than its own cap, even when the caller allows more', () => {
    spawned.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    nativeProcessRows(60_000)
    expect(spawned).toHaveBeenCalledWith(BIN, ['--process-rows-v1'], expect.objectContaining({ timeout: 5_000 }))
  })

  it('an older binary that prints usage and gives no listing is no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, '', USAGE))
    expect(nativeProcessRows(60_000)).toBeNull()
  })

  it('a listing cut short before its end line is no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, `${ROWS_HEADER}100 4 1700000000123\n`))
    expect(nativeProcessRows(60_000)).toBeNull()
  })

  it('a listing whose end count differs from its rows is no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, `${ROWS_HEADER}100 4 1700000000123\nend 2\n`))
    expect(nativeProcessRows(60_000)).toBeNull()
  })

  it('text that is not a listing is no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, 'hello\n'))
    expect(nativeProcessRows(60_000)).toBeNull()
  })

  it('a timed-out binary is no listing and is not asked again', () => {
    spawned.mockReturnValueOnce(failedWith(Object.assign(new Error('spawnSync tg-hook.exe ETIMEDOUT'), { code: 'ETIMEDOUT' })))
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('a missing binary is no listing and is never spawned', () => {
    present.binary = false
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('a listing that does not parse is tried once: later asks spawn nothing', () => {
    spawned.mockReturnValueOnce(exitWith(0, 'hello\n'))
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('off Windows nothing is asked', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })
})

describe('windowsProcessRows asks the packaged tg-hook before PowerShell', () => {
  it('takes the listing from tg-hook and starts no PowerShell', () => {
    spawned.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    expect(windowsProcessRows()).toEqual([[100, 4, 1700000000123], [200, 100, 1700000001000]])
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('gives PowerShell only what the tg-hook ask left of the limit', () => {
    spawned.mockImplementationOnce(() => {
      clockMs += 4_000
      return exitWith(1)
    })
    spawned.mockReturnValueOnce(exitWith(0, '100 4 1700000000123\n'))
    windowsProcessRows()
    expect(spawned).toHaveBeenNthCalledWith(1, BIN, ['--process-rows-v1'], expect.objectContaining({ timeout: 5_000 }))
    expect(spawned).toHaveBeenNthCalledWith(2, windowsPowerShellPath(), expect.any(Array), expect.objectContaining({ timeout: 6_000 }))
  })

  it('asks PowerShell when tg-hook gives no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, '', USAGE))
    spawned.mockReturnValueOnce(exitWith(1, ''))
    windowsProcessRows()
    expect(spawned).toHaveBeenCalledTimes(2)
    expect(spawned.mock.calls[1]?.[0]).toBe(windowsPowerShellPath())
  })
})

describe('nativeProcessInfo reads the packaged tg-hook answer for one pid', () => {
  it('maps a found answer to its command line, creation time and working set', () => {
    spawned.mockReturnValueOnce(exitWith(0, FOUND_7))
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'found', commandLine: 'node tg é', createdIso: '2027-01-01T00:00:00.1234560Z', rssBytes: 4096 })
    expect(spawned).toHaveBeenCalledWith(BIN, ['--process-info-v1', '7'], expect.objectContaining({ windowsHide: true, killSignal: 'SIGKILL' }))
  })

  it('maps a gone answer to gone', () => {
    spawned.mockReturnValueOnce(exitWith(0, GONE_7))
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'gone' })
  })

  it('maps a withheld command line to an empty one', () => {
    spawned.mockReturnValueOnce(exitWith(0, FOUND_7.replace('"node tg é"', 'null')))
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'found', commandLine: '', createdIso: '2027-01-01T00:00:00.1234560Z', rssBytes: 4096 })
  })

  it('a found answer with a malformed creation time is no answer, and the binary is not used again', () => {
    spawned.mockReturnValueOnce(exitWith(0, FOUND_7.replace('2027-01-01T00:00:00.1234560Z', '2027-01-01')))
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('an answer for another pid is no answer, and the binary is not used again', () => {
    spawned.mockReturnValueOnce(exitWith(0, GONE_7.replace('"pid":7', '"pid":9')))
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(nativeProcessInfo(8, 60_000)).toBeNull()
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('a non-zero exit answers only its own pid: the next pid is still asked', () => {
    spawned.mockReturnValueOnce(exitWith(1))
    spawned.mockReturnValueOnce(exitWith(0, GONE_8))
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(nativeProcessInfo(8, 60_000)).toEqual({ status: 'gone' })
    expect(spawned).toHaveBeenCalledTimes(2)
  })

  it('a zero share is never asked, since spawnSync reads a zero timeout as no limit', () => {
    spawned.mockReturnValueOnce(exitWith(0, GONE_7))
    expect(nativeProcessInfo(7, 0)).toBeNull()
    expect(nativeProcessRows(0)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('a found answer with no memory in use is a valid answer', () => {
    spawned.mockReturnValueOnce(exitWith(0, FOUND_7.replace('"rssBytes":4096', '"rssBytes":0')))
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'found', commandLine: 'node tg é', createdIso: '2027-01-01T00:00:00.1234560Z', rssBytes: 0 })
  })

  it('a pid that is not a positive integer is never asked', () => {
    expect(nativeProcessInfo(0, 60_000)).toBeNull()
    expect(nativeProcessInfo(1.5, 60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })
})

describe('an unusable tg-hook is skipped for 60 s of monotonic time, then asked again', () => {
  it('a timed-out ask is skipped inside its window and asked again at the window end', () => {
    spawned.mockReturnValueOnce(failedWith(Object.assign(new Error('spawnSync tg-hook.exe ETIMEDOUT'), { code: 'ETIMEDOUT' })))
    spawned.mockReturnValueOnce(exitWith(0, GONE_7))
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    clockMs = 59_999
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).toHaveBeenCalledTimes(1)
    clockMs = 60_000
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'gone' })
    expect(spawned).toHaveBeenCalledTimes(2)
  })
})

// Provenance: CAPTURE (token-goat@2.9.39 tg-hook.exe, sha256 9b748ba6..., stdin closed: exit 0, stdout `{}`, no newline)
const OLD_STDOUT = '{}'
// Provenance: CAPTURE (the same two runs: stderr, 188 bytes, usage text)
const OLD_STDERR = 'usage: tg-hook --harness NAME --event EVENT --entry PATH [--script-dir DIR] -- COMMAND [ARG...]\n       tg-hook --selftest | --selftest-vectors | --selftest-real [NAME...] | --selftest-env\n'

describe('a tg-hook from token-goat 2.9.39 gives no answer to either ask', () => {
  it('its listing answer is no listing', () => {
    spawned.mockReturnValueOnce(exitWith(0, OLD_STDOUT, OLD_STDERR))
    expect(nativeProcessRows(60_000)).toBeNull()
  })

  it('its answer for a live pid is no answer', () => {
    spawned.mockReturnValueOnce(exitWith(0, OLD_STDOUT, OLD_STDERR))
    expect(nativeProcessInfo(7340, 60_000)).toBeNull()
  })
})

describe('the native opt-out stops the process lookups: no answer and no tg-hook spawn', () => {
  beforeEach(() => {
    // A spawn that would answer: with the opt-out ignored, the assertions below see a real call.
    spawned.mockReturnValue(exitWith(0, GONE_7))
  })

  afterEach(() => {
    NodeFs.rmSync(configPath(), { force: true })
  })

  it('a config file with native = "off" under [hooks] answers the rows ask with null, spawning nothing', () => {
    NodeFs.mkdirSync(path.dirname(configPath()), { recursive: true })
    NodeFs.writeFileSync(configPath(), '[hooks]\nnative = "off"\n', 'utf8')
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('a config file with native = "off" under [hooks] answers the pid ask with null, spawning nothing', () => {
    NodeFs.mkdirSync(path.dirname(configPath()), { recursive: true })
    NodeFs.writeFileSync(configPath(), '[hooks]\nnative = "off"\n', 'utf8')
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('TOKEN_GOAT_NATIVE_HOOKS=0 answers the rows ask with null, spawning nothing', () => {
    vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '0')
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('TOKEN_GOAT_NATIVE_HOOKS=0 answers the pid ask with null, spawning nothing', () => {
    vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '0')
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })
})

describe('TG_NATIVE_LOOKUPS is decided before the registered policy', () => {
  it('TG_NATIVE_LOOKUPS=1 allows the rows ask although the settings say off', () => {
    vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '0')
    vi.stubEnv('TG_NATIVE_LOOKUPS', '1')
    spawned.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    expect(nativeProcessRows(60_000)).toHaveLength(2)
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('TG_NATIVE_LOOKUPS=1 allows the pid ask although the settings say off', () => {
    vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '0')
    vi.stubEnv('TG_NATIVE_LOOKUPS', '1')
    spawned.mockReturnValueOnce(exitWith(0, GONE_7))
    expect(nativeProcessInfo(7, 60_000)).toEqual({ status: 'gone' })
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('TG_NATIVE_LOOKUPS=0 refuses the rows ask although the settings say auto, spawning nothing', () => {
    vi.stubEnv('TG_NATIVE_LOOKUPS', '0')
    expect(nativeProcessRows(60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })

  it('TG_NATIVE_LOOKUPS=0 refuses the pid ask although the settings say auto, spawning nothing', () => {
    vi.stubEnv('TG_NATIVE_LOOKUPS', '0')
    expect(nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawned).not.toHaveBeenCalled()
  })
})

describe('a lookup with no registered policy, or a throwing one, refuses', () => {
  // A fresh module graph has no policy, since only src/config.ts registers one; the spawn mock is read from that same graph.
  async function freshLookups() {
    vi.resetModules()
    const lookups = await import('../src/native_process_query.js')
    const childProcess = await import('node:child_process')
    return { lookups, spawnedFresh: vi.mocked(childProcess.spawnSync) }
  }

  it('with no policy registered, both asks refuse and spawn nothing', async () => {
    const { lookups, spawnedFresh } = await freshLookups()
    expect(lookups.nativeProcessRows(60_000)).toBeNull()
    expect(lookups.nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawnedFresh).not.toHaveBeenCalled()
    // Positive control: once a policy allows, the same graph spawns, so the refusals above were not an inert mock.
    lookups.setNativeLookupPolicy(() => true)
    spawnedFresh.mockReturnValueOnce(exitWith(0, TWO_ROWS))
    expect(lookups.nativeProcessRows(60_000)).toHaveLength(2)
    expect(spawnedFresh).toHaveBeenCalledTimes(1)
  })

  it('a policy that throws refuses both asks, spawning nothing', async () => {
    const { lookups, spawnedFresh } = await freshLookups()
    lookups.setNativeLookupPolicy(() => {
      throw new Error('settings unreadable')
    })
    expect(lookups.nativeProcessRows(60_000)).toBeNull()
    expect(lookups.nativeProcessInfo(7, 60_000)).toBeNull()
    expect(spawnedFresh).not.toHaveBeenCalled()
  })
})
