// Provenance: HAND-DERIVED. Scripted ps and taskkill replies; process.kill is stubbed, nothing is signalled.
import type * as ChildProcessModule from 'node:child_process'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { commandLineRuleSource } from '../src/claude_hidden_rules.js'
import { runPhpLintProcess } from '../src/cli_structured.js'
import { readAllProcesses } from '../src/cli_doctor_process.js'
import { killProcessTree, recheckChild } from '../src/process_tree.js'
import { queryProcessStartTime, zombiePids } from '../src/resident_process.js'
import { installPosixPs, type PosixPsSeam } from './helpers/posix_ps_seam.js'

// Every spawnSync file in call order, and the stdout the next run prints.
const spawned = vi.hoisted(() => ({ files: [] as string[], stdout: '' }))
const spawnedAsync = vi.hoisted(() => ({ files: [] as string[] }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  return {
    ...real,
    // Records the program of every async spawn and runs it for real; the files these rows name do not exist, so nothing starts.
    spawn: (file: string, ...rest: unknown[]) => {
      spawnedAsync.files.push(file)
      return (real.spawn as (...a: unknown[]) => ChildProcessModule.ChildProcess)(file, ...rest)
    },
    spawnSync: (file: string) => {
      spawned.files.push(file)
      return { status: 0, stdout: spawned.stdout, stderr: '', pid: 0, output: [], signal: null, error: undefined }
    },
  }
})

const NO_WAIT = { isGone: () => true, pause: () => {}, groupBusy: () => false }
// A root that is not this process: killProcessTree refuses its own pid.
const ROOT_PID = 4242
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const savedSystemRoot = process.env['SystemRoot']
const savedWindir = process.env['windir']
let seam: PosixPsSeam | undefined

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

beforeEach(() => {
  spawned.files = []
  spawned.stdout = ''
  spawnedAsync.files = []
  vi.spyOn(process, 'kill').mockImplementation(() => true)
})

afterEach(() => {
  seam?.restore()
  seam = undefined
  if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
  setEnv('SystemRoot', savedSystemRoot)
  setEnv('windir', savedWindir)
  vi.restoreAllMocks()
})

describe('every ps and taskkill the process paths run is named by an absolute path', () => {
  it('the process-tree walk lists the table through the absolute ps', () => {
    seam = installPosixPs()
    spawned.stdout = `${ROOT_PID} 1\n101 ${ROOT_PID}\n`
    killProcessTree(ROOT_PID, NO_WAIT)
    expect(spawned.files.length, 'the walk ran ps').toBeGreaterThan(0)
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  it('taskkill is spawned by an absolute path when SystemRoot is relative', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    setEnv('SystemRoot', 'relative-root')
    setEnv('windir', undefined)
    killProcessTree(ROOT_PID, NO_WAIT)
    expect(spawned.files, 'taskkill was spawned once').toHaveLength(1)
    expect(path.win32.isAbsolute(spawned.files[0] ?? ''), 'taskkill was named by a relative path').toBe(true)
  })

  // Linux reads /proc for zombies (HAS_PROCFS), so this ps branch runs on other POSIX hosts and on Windows.
  it.skipIf(process.platform === 'linux')('zombies are read through the absolute ps where there is no /proc', () => {
    seam = installPosixPs()
    spawned.stdout = '  101 Z\n'
    expect(zombiePids([101], false), 'the zombie was listed').toEqual([101])
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  it('a start time is read through the absolute ps', () => {
    seam = installPosixPs()
    spawned.stdout = 'Thu Dec  3 13:00:00 2026\n'
    expect(queryProcessStartTime(101), 'the start time was read').toBe('Thu Dec  3 13:00:00 2026')
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  it('the process list is read through the absolute ps', () => {
    seam = installPosixPs()
    spawned.stdout = '  101     1 Thu Dec  3 13:00:00 2026 /usr/bin/node /x/y.js\n'
    readAllProcesses()
    expect(spawned.files.length, 'ps was run').toBeGreaterThan(0)
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  it('with no absolute ps on PATH no ps is run and the start time is unknown', () => {
    seam = installPosixPs()
    setEnv('PATH', '')
    spawned.stdout = 'Thu Dec  3 13:00:00 2026\n'
    expect(queryProcessStartTime(101), 'no start time was read').toBeNull()
    expect(spawned.files, 'no bare ps was run').toEqual([])
  })

  // Linux reads /proc for the command line, so this ps branch runs on other POSIX hosts and on Windows.
  it.skipIf(process.platform === 'linux')('the hidden-rule check reads the command line via absolute ps', () => {
    seam = installPosixPs()
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    spawned.stdout = '/usr/bin/claude --dangerously-skip-permissions\n'
    commandLineRuleSource({ CLAUDE_PID: '101', CLAUDE_CODE_ENTRYPOINT: 'cli' })
    expect(spawned.files.length, 'the command line was queried').toBeGreaterThan(0)
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  // A name that arrives as a parameter and is handed on to spawnOwned is the shape the old bare `php` took.
  it('php-lint starts the php it was named by an absolute path, even when named bare and absent from PATH', async () => {
    const savedPath = process.env['PATH']
    setEnv('PATH', path.join(path.parse(process.execPath).root, 'no-such-dir-for-php'))
    try {
      const result = await runPhpLintProcess('php', ['-l', 'a.php'], 10_000)
      expect(result.errorCode, 'the spawn reached the OS and found nothing').toBe('ENOENT')
    } finally {
      setEnv('PATH', savedPath)
    }
    expect(spawnedAsync.files, 'php was spawned once').toHaveLength(1)
    expect(path.isAbsolute(spawnedAsync.files[0] ?? ''), `php was spawned by the name ${spawnedAsync.files[0]}`).toBe(true)
  })

  it('killProcessTree signals neither pid 1 nor this process', () => {
    killProcessTree(1, NO_WAIT)
    killProcessTree(process.pid, NO_WAIT)
    expect(spawned.files, 'a walk or taskkill ran for pid 1 or this process').toEqual([])
    expect(process.kill, 'a signal was sent').not.toHaveBeenCalled()
  })
})

describe('a Windows process listing with no process rows is unreadable, never an empty table', () => {
  it('an empty or garbled listing does not read the process as exited', () => {
    spawned.stdout = ''
    expect(recheckChild(101, 1, 0), 'an empty listing was read as a table').toBe('unreadable')
    spawned.stdout = 'not a process row\n'
    expect(recheckChild(101, 1, 0), 'a garbled listing was read as a table').toBe('unreadable')
  })
})
