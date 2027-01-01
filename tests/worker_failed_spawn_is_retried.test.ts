// Provenance: FORMAT-DERIVED from node:child_process, whose spawn returns a ChildProcess with `pid === undefined` when the process cannot start (https://nodejs.org/api/child_process.html, `subprocess.pid`); the spawn boundary is replaced by that child, everything above it is the real ensureWorkerAlive and startDetachedWorker.
/** A first worker start that fails must not leave the data folder without a worker for the whole liveness throttle: the next hook call has to try again. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import type * as childProcess from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnCalls = vi.hoisted(() => ({ count: 0, failing: true }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const spawnArgs = args[1]
      // Only the worker daemon launch is counted and faked; any other spawn keeps its real behaviour.
      if (Array.isArray(spawnArgs) && spawnArgs.includes('--worker-daemon')) {
        spawnCalls.count += 1
        if (spawnCalls.failing) return Object.assign(new EventEmitter(), { pid: undefined, unref: () => undefined }) as unknown as ReturnType<typeof actual.spawn>
      }
      return actual.spawn(...args)
    },
  }
})

process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'

import { ensureWorkerAlive, stopWorker } from '../src/worker_lifecycle.js'
import { removeTree } from './helpers/remove_tree.js'

let dir = ''

beforeEach(() => {
  spawnCalls.count = 0
  spawnCalls.failing = true
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failed-spawn-'))
})

afterEach(() => {
  if (!spawnCalls.failing) stopWorker(dir)
  removeTree(dir)
})

describe('ensureWorkerAlive after a spawn that failed', () => {
  it('tries again once the short back-off has passed, not after the five-minute throttle', () => {
    ensureWorkerAlive(dir)
    expect(spawnCalls.count).toBe(1)
    // Inside the back-off a start that keeps failing is not retried on every hook call.
    ensureWorkerAlive(dir)
    expect(spawnCalls.count).toBe(1)
    // The back-off is the marker's remaining life: a failed start leaves under a minute of the five, so a marker aged by that minute stands in for the wait.
    const marker = path.join(dir, 'worker-healthcheck.marker')
    const age = Date.now() - fs.statSync(marker).mtimeMs
    expect(age).toBeGreaterThan(4 * 60_000)
    const aged = new Date(Date.now() - age - 60_000)
    fs.utimesSync(marker, aged, aged)
    ensureWorkerAlive(dir)
    expect(spawnCalls.count).toBe(2)
  })

  it('still throttles a call that follows a spawn that worked', () => {
    // The throttle exists so a burst of edit hooks does one liveness check; a failed spawn lifts it, a started worker does not.
    spawnCalls.failing = false
    ensureWorkerAlive(dir)
    const afterFirst = spawnCalls.count
    expect(afterFirst).toBe(1)
    ensureWorkerAlive(dir)
    expect(spawnCalls.count).toBe(afterFirst)
  })
})
