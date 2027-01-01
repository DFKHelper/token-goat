import type * as ChildProcess from 'node:child_process'

import { describe, expect, it, vi } from 'vitest'

import { type Job, runJobs } from '../src/hook_selftest.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

// Counts each process the self-test starts; the mock passes every call through to the real module.
const spawns = vi.hoisted(() => ({ count: 0 }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  const counted = <F extends (...args: never[]) => unknown>(fn: F): F =>
    ((...args: unknown[]) => {
      spawns.count += 1
      return (fn as unknown as (...rest: unknown[]) => unknown)(...args)
    }) as unknown as F
  return { ...actual, spawn: counted(actual.spawn), spawnSync: counted(actual.spawnSync) }
})

// A real shell exits 3 here, so the stand-in's healthy answer (status 0) is distinguishable.
const probe: Job = { shell: 'sh', command: 'exit 3', input: '' }

describe('useStubbedHookSelftest', () => {
  useStubbedHookSelftest()

  it('answers healthy and starts no process while the stand-in is installed', () => {
    spawns.count = 0
    expect(runJobs([probe])).toEqual([{ status: 0, stdout: '{}', stderr: '' }])
    expect(spawns.count).toBe(0)
  })
})

describe('the real runner after the stand-in', () => {
  it('runs the real shell again once the stand-in is removed', () => {
    spawns.count = 0
    expect(runJobs([probe])[0]?.status).toBe(3)
    expect(spawns.count).toBeGreaterThan(0)
  })
})
