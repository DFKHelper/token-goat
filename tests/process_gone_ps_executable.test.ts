// Provenance: HAND-DERIVED (synthetic pid and an empty ps stand-in; spawnSync is mocked, so no ps runs).
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type * as ChildProcess from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stillRunning } from '../src/process_gone.js'

const spawnSyncMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  spawnSync: spawnSyncMock,
}))

const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const savedPath = process.env['PATH']
let tempDir: string | undefined

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

/** A clock the probes read: pause advances it, so the budget runs out with no real wait. */
function fakeClock(): { now: () => number; pause: (ms: number) => void } {
  let elapsed = 0
  return {
    now: () => elapsed,
    pause: (ms) => {
      elapsed += ms
    },
  }
}

beforeEach(() => {
  spawnSyncMock.mockReset()
  spawnSyncMock.mockReturnValue({ status: 0, stdout: '' })
})

afterEach(() => {
  if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform)
  if (savedPath === undefined) delete process.env['PATH']
  else process.env['PATH'] = savedPath
  if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true })
  tempDir = undefined
})

describe('stillRunning ps lookup', () => {
  it('win32 never spawns ps and judges liveness by signal 0', () => {
    setPlatform('win32')
    const alive = stillRunning([process.pid], fakeClock())
    expect(alive).toEqual([process.pid])
    expect(spawnSyncMock.mock.calls.filter(([file]) => file === 'ps')).toEqual([])
  })

  it('POSIX runs ps from its resolved absolute path, never a bare name', () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'tg-ps-exe-'))
    writeFileSync(path.join(tempDir, 'ps'), '', { mode: 0o755 })
    process.env['PATH'] = tempDir
    setPlatform('linux')
    stillRunning([process.pid], fakeClock())
    const file = spawnSyncMock.mock.calls[0]?.[0]
    expect(typeof file).toBe('string')
    expect(path.isAbsolute(file as string)).toBe(true)
    expect(realpathSync(file as string)).toBe(realpathSync(path.join(tempDir, 'ps')))
  })
})
