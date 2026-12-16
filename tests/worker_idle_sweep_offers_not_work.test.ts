import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { appendReconcileRequest } from '../src/dirty_queue.js'
import type * as PreflightModule from '../src/embed_preflight.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { canonicalizeIndexPath } from '../src/parser.js'
import { SWEEP_MIN_INTERVAL_MS } from '../src/reconcile_requests.js'
import { processDirtyBatch, runWorkerLoop } from '../src/worker.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'

// The embed model is held, as on a machine whose download has not finished: a drain indexes a file but never embeds it.
vi.mock('../src/embed_preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof PreflightModule>()),
  modelDownloadHeld: () => true,
}))

const DAY_MS = 24 * 60 * 60 * 1000
// Fake time one poll interval long per stop check; the loop asks twice a cycle, so a cycle is about 4 s.
const TICK_MS = 2_000
const IDLE_EXIT_MS = 2 * SWEEP_MIN_INTERVAL_MS
const MAX_CALLS = 400

describe('a sweep that re-offers a file it cannot embed does not hold an idle worker open', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('exits by itself while a hook keeps requesting sweeps that offer an indexed, unembedded file', async () => {
    const dir = gitRepoWithCommit()
    const file = path.join(dir, 'a.txt')
    recordIndexedRoot(dir, globalDbPath())
    // Indexed by the real drain with the model held: the files row keeps a NULL embed_sha.
    processDirtyBatch([file])
    // Chunks kept with no embed_sha: reconcile offers this file as embedStale on every sweep, though its content never moves.
    getDb(globalDbPath())
      .prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, 1, 1, ?, ?)')
      .run(canonicalizeIndexPath(file), 'one', 'code')
    let nowMs = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    let calls = 0
    let stopRequested = false
    const shouldStopAfterHookRequest = (): boolean => {
      nowMs += TICK_MS
      calls += 1
      if (calls > MAX_CALLS) stopRequested = true
      if (!stopRequested) appendReconcileRequest(dataDir(), dir)
      return stopRequested
    }
    await runWorkerLoop(dataDir(), 5, shouldStopAfterHookRequest, { pidFileGraceMs: DAY_MS, idleExitMs: IDLE_EXIT_MS })

    expect(stopRequested, 'the loop only ended because the test asked it to stop: the re-offered file kept the worker busy').toBe(false)
  }, 40_000)
})

describe('a sweep that queues real drift keeps an idle worker open for one more cycle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('does not exit before the drift its sweep queued is drained', async () => {
    const dir = gitRepoWithCommit()
    const file = path.join(dir, 'a.txt')
    recordIndexedRoot(dir, globalDbPath())
    processDirtyBatch([file])
    const indexedSha = (): string | undefined => {
      const row = getDb(globalDbPath())
        .prepare('SELECT sha FROM files WHERE path = ?')
        .get(canonicalizeIndexPath(file)) as { sha: string } | undefined
      return row?.sha
    }
    const shaBefore = indexedSha()
    fs.writeFileSync(file, 'two\n')
    appendReconcileRequest(dataDir(), dir)
    let nowMs = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    let calls = 0
    let stopRequested = false
    const shouldStop = (): boolean => {
      nowMs += TICK_MS
      calls += 1
      if (calls > MAX_CALLS) stopRequested = true
      return stopRequested
    }
    // The idle threshold is under one tick: cycle one is idle unless the queued file counts as pending work.
    await runWorkerLoop(dataDir(), 5, shouldStop, { pidFileGraceMs: DAY_MS, idleExitMs: 1 })

    expect(stopRequested, 'the loop only ended because the test asked it to stop').toBe(false)
    expect(indexedSha(), 'the worker exited before draining the file its sweep queued').not.toBe(shaBefore)
  }, 40_000)
})
