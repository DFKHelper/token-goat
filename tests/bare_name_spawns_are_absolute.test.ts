// Provenance: HAND-DERIVED. Scripted ps and taskkill replies; process.kill is stubbed, nothing is signalled.
import type * as ChildProcessModule from 'node:child_process'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readAllProcesses } from '../src/cli_doctor_process.js'
import { killProcessTree } from '../src/process_tree.js'
import { queryProcessStartTime, zombiePids } from '../src/resident_process.js'
import { installPosixPs, type PosixPsSeam } from './helpers/posix_ps_seam.js'

// Every spawnSync file in call order, and the stdout the next run prints.
const spawned = vi.hoisted(() => ({ files: [] as string[], stdout: '' }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  return {
    ...real,
    spawnSync: (file: string) => {
      spawned.files.push(file)
      return { status: 0, stdout: spawned.stdout, stderr: '', pid: 0, output: [], signal: null, error: undefined }
    },
  }
})

const NO_WAIT = { isGone: () => true, pause: () => {}, groupBusy: () => false }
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
    spawned.stdout = `${process.pid} 1\n101 ${process.pid}\n`
    killProcessTree(process.pid, NO_WAIT)
    expect(spawned.files.length, 'the walk ran ps').toBeGreaterThan(0)
    for (const file of spawned.files) expect(file, 'ps was spawned by a bare name').toBe(seam.target)
  })

  it('taskkill is spawned by an absolute path when SystemRoot is relative', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    setEnv('SystemRoot', 'relative-root')
    setEnv('windir', undefined)
    killProcessTree(process.pid, NO_WAIT)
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
})
