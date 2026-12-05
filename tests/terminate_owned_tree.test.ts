import { type ChildProcess, spawn } from 'node:child_process'
import type * as NodeChildProcess from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { psBinary } from '../src/process_gone.js'
import * as residentProcess from '../src/resident_process.js'
import { killAllIfCommandLine } from './helpers/kill_if_command_line.js'

// The ps seam: a spawnSync run of the ps binary is answered here (stdout null means the run failed), every other spawnSync passes through; queued answers go first, in order.
const ps = vi.hoisted(() => ({ target: null as string | null, stdout: null as string | null, sequence: [] as (string | null)[], calls: 0 }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof NodeChildProcess>()
  const passThrough = real.spawnSync as unknown as (...args: unknown[]) => unknown
  const scripted = (file: string, ...rest: unknown[]): unknown => {
    if (ps.target === null || file !== ps.target) return passThrough(file, ...rest)
    ps.calls++
    const queued = ps.sequence.shift()
    const stdout = queued === undefined ? ps.stdout : queued
    if (stdout === null) return { status: null, stdout: '', stderr: '', pid: 0, output: [], signal: null, error: new Error('ps refused') }
    return { status: 0, stdout, stderr: '', pid: 0, output: [], signal: null }
  }
  return { ...real, spawnSync: scripted as unknown as typeof real.spawnSync }
})

ps.target = psBinary()

const GRANDCHILD_MARKER = 'tg-owned-tree-grandchild'
const children: ChildProcess[] = []
const grandchildPids: number[] = []

function spawnDetached(code: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true })
  children.push(child)
  return child
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once('exit', () => resolve())
  })
}

// Every signal to a process group reports success without reaching the real group; process ids report no such process.
function fakeGroupAlive(): { signals: string[]; restore: () => void } {
  const signals: string[] = []
  const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0) {
      signals.push(String(signal))
      return true
    }
    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
  }) as typeof process.kill)
  return { signals, restore: () => spy.mockRestore() }
}

afterEach(async () => {
  vi.restoreAllMocks()
  const scriptedTarget = ps.target
  ps.target = null
  ps.calls = 0
  ps.sequence.length = 0
  const errors: unknown[] = []
  try {
    for (const pid of grandchildPids.splice(0)) {
      try {
        killAllIfCommandLine([pid], (commandLine) => commandLine.includes(GRANDCHILD_MARKER))
      } catch (error) {
        errors.push(error)
      }
    }
  } finally {
    ps.target = scriptedTarget
  }
  for (const child of children.splice(0)) {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited(child)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw errors[0]
})

describe.skipIf(process.platform === 'win32')('terminateOwnedTree', () => {
  it('ends a group whose leader is its only member without reading ps', async () => {
    const child = spawnDetached('setTimeout(() => {}, 60000)')
    expect(await residentProcess.terminateOwnedTree(child, true)).toBe(true)
    expect(child.signalCode).toBe('SIGKILL')
    expect(ps.calls).toBe(0)
  })

  it('reports a survivor when a grandchild keeps the group alive and ps cannot read it', async () => {
    const parentCode = `const c = require('node:child_process').spawn(process.execPath, ['-e', '/* ${GRANDCHILD_MARKER} */ setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid))`
    const parent = spawn(process.execPath, ['-e', parentCode], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    children.push(parent)
    const grandchild = await new Promise<number>((resolve) => {
      parent.stdout?.once('data', (data: Buffer) => resolve(Number(data.toString('utf8').trim())))
    })
    grandchildPids.push(grandchild)
    await exited(parent)
    const { signals, restore } = fakeGroupAlive()
    ps.stdout = null
    expect(await residentProcess.terminateOwnedTree(parent, true)).toBe(false)
    expect(signals).toContain('SIGKILL')
    // The group is re-read until the budget is spent, so the count is not fixed: a failed read stays busy.
    expect(ps.calls).toBeGreaterThan(0)
    restore()
    expect(() => process.kill(grandchild, 0)).not.toThrow()
  })

  it('reads a zombie leader that ps lists as gone', async () => {
    const child = spawnDetached('0')
    await exited(child)
    fakeGroupAlive()
    ps.stdout = `${child.pid} ${child.pid} Z\n`
    expect(await residentProcess.terminateOwnedTree(child, true)).toBe(true)
    expect(ps.calls).toBe(1)
  })

  it('does not count a member still listed live at the first read as a survivor when the next read finds it gone', async () => {
    const child = spawnDetached('0')
    await exited(child)
    fakeGroupAlive()
    ps.stdout = null
    ps.sequence.push(`${child.pid} ${child.pid} S\n`, '')
    expect(await residentProcess.terminateOwnedTree(child, true)).toBe(true)
    expect(ps.calls).toBe(2)
  })
})
