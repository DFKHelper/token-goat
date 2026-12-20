import { EventEmitter } from 'node:events'
import type * as childProcess from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as prepush from '../scripts/prepush-green.mjs'

// Fault seams for the calls the tool makes to git and taskkill. A row sets one to make a call fail or stall; an unset seam runs the real call.
const hooks = vi.hoisted(() => ({
  spawn: undefined as undefined | ((args: readonly string[]) => unknown),
  taskkill: undefined as undefined | ((args: readonly string[], opts: childProcess.SpawnSyncOptions) => { status: number | null }),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    spawn: (cmd: string, args: readonly string[], opts: childProcess.SpawnOptions) => hooks.spawn?.(args) ?? actual.spawn(cmd, args, opts),
    spawnSync: (cmd: string, args: readonly string[], opts: childProcess.SpawnSyncOptions) =>
      cmd === 'taskkill' && hooks.taskkill ? hooks.taskkill(args, opts) : actual.spawnSync(cmd, args, opts),
  }
})

// Beyond any OS pid range, so a kill that reached the real process table would find nothing
const FAKE_PID = 1_999_999_999
const made: EventEmitter[] = []

// A git stand-in that never finishes unless a row ends it; its stdout and destroy are recorded so the row can check the pipe was closed
function fakeChild(pid: number | undefined = FAKE_PID) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
    kill: vi.fn(() => true),
  })
  made.push(child)
  return child
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

beforeEach(() => {
  // Stubbed before any call so a row that reaches kill sends no signal
  vi.spyOn(process, 'kill').mockImplementation(() => true)
  hooks.taskkill = () => ({ status: 0 })
})

afterEach(() => {
  for (const child of made.splice(0)) child.emit('exit', null)
  hooks.spawn = undefined
  hooks.taskkill = undefined
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform)
  vi.restoreAllMocks()
})

describe('prepush-green bounds', () => {
  it('bounds the Windows taskkill, and when it fails ends the owned child and closes its pipe', async () => {
    setPlatform('win32')
    const timeouts: Array<number | undefined> = []
    hooks.taskkill = (_args, opts) => {
      timeouts.push(opts.timeout)
      return { status: 1 }
    }
    const child = fakeChild()
    // The first git call stalls past its 1 ms budget, so the snapshot timer runs killTree on it
    hooks.spawn = () => child
    expect(await prepush.treeId(process.cwd(), 1)).toBeNull()
    expect(timeouts).toEqual([expect.any(Number)])
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1)
  })
})
