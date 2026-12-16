/** A path requeued after a locked read is pending work: the loop must poll again before it idle-exits or retires, or nothing drains it. The locked first read is injected by wrapping fingerprintFileWithBytes; the claim, requeue and loop exits run unmodified. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as Fingerprint from '../src/fingerprint.js'
import type * as Preflight from '../src/embed_preflight.js'

// A drained file would dispatch an embed call once the loop is past its drain; holding the model download keeps the loop from reaching one.
vi.mock('../src/embed_preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Preflight>()
  return { ...actual, modelDownloadHeld: () => true }
})

// The first read of the watched path fails as a file held open by another process does; every later read is the real one.
const hooks = vi.hoisted(() => ({
  watched: null as null | string,
  reads: 0,
  onLockedRead: null as null | (() => void),
}))
vi.mock('../src/fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Fingerprint>()
  return {
    ...actual,
    fingerprintFileWithBytes: (filePath: string) => {
      if (filePath !== hooks.watched) return actual.fingerprintFileWithBytes(filePath)
      hooks.reads++
      if (hooks.reads !== 1) return actual.fingerprintFileWithBytes(filePath)
      hooks.onLockedRead?.()
      return null
    },
  }
})

import { closeDb, getDb } from '../src/db.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

const TEN_MINUTES_MS = 10 * 60_000
const dirs: string[] = []

function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  hooks.watched = null
  hooks.reads = 0
  hooks.onLockedRead = null
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      // best-effort
    }
  }
})

// One dirty file whose first read is locked, and a pid file naming this process so no pid-file retire fires.
function queueLockedFile(): { dir: string; file: string; queuePath: string } {
  const dir = scratch('tg-idle-requeue-')
  const repo = scratch('tg-idle-requeue-repo-')
  const file = path.join(repo, 'idle_requeue.ts')
  fs.writeFileSync(file, 'export const idleRequeued = 1\n')
  const queuePath = dirtyQueuePathFor(dir)
  fs.mkdirSync(path.dirname(queuePath), { recursive: true })
  fs.writeFileSync(queuePath, `${file}\n`)
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  hooks.watched = file
  return { dir, file, queuePath }
}

function indexedRows(dir: string): number {
  const sql = "SELECT COUNT(*) AS n FROM symbols WHERE name = 'idleRequeued'"
  return (getDb(path.join(dir, 'global.db')).prepare(sql).get() as { n: number }).n
}

describe('a path requeued by a locked read stays pending until the loop polls again', () => {
  it('does not idle-exit past the requeued path before it is indexed', async () => {
    const { dir, file, queuePath } = queueLockedFile()
    // Ten idle minutes elapse during the locked read, so the idle check is past its threshold when the requeue lands.
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    hooks.onLockedRead = () => {
      clockOffsetMs += TEN_MINUTES_MS
    }
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    // Backstop only: a loop that never re-reads ends after 50 turns and fails the assertions, rather than hanging.
    let stopTurns = 50
    try {
      await runWorkerLoop(dir, 5, () => hooks.reads >= 2 || --stopTurns < 0, { idleExitMs: 60_000 })
    } finally {
      clock.mockRestore()
    }
    expect(hooks.reads, 'the requeued path was never read again after the locked read').toBeGreaterThanOrEqual(2)
    expect(indexedRows(dir), 'the path requeued by a locked read is not indexed when the loop returns').toBe(1)
    const left = fs.existsSync(queuePath) ? fs.readFileSync(queuePath, 'utf8') : ''
    expect(left, 'the live queue still names the requeued path when the loop returns').not.toContain(file)
  })

  it('does not retire at its lifetime ceiling while a requeued path is pending', async () => {
    const { dir } = queueLockedFile()
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    hooks.onLockedRead = () => {
      clockOffsetMs += TEN_MINUTES_MS
    }
    // Only the lifetime clock moves: ten minutes past a five-minute ceiling at the first idle point.
    const clockMs = (): number => realNow() + clockOffsetMs
    let stopTurns = 50
    await runWorkerLoop(dir, 5, () => hooks.reads >= 2 || --stopTurns < 0, {
      idleExitMs: 24 * 60 * 60_000,
      maxLifetimeMs: 5 * 60_000,
      clockMs,
    })
    expect(hooks.reads, 'the loop retired before the requeued path was read again').toBeGreaterThanOrEqual(2)
    expect(indexedRows(dir), 'the loop retired with the requeued path still unindexed').toBe(1)
  })
})
