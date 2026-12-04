import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { appendReconcileRequest } from '../src/dirty_queue.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { SWEEP_MIN_INTERVAL_MS } from '../src/reconcile_requests.js'
import { runWorkerLoop } from '../src/worker.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'

const DAY_MS = 24 * 60 * 60 * 1000
const STEP_MS = SWEEP_MIN_INTERVAL_MS + 1
const IDLE_EXIT_MS = 2 * SWEEP_MIN_INTERVAL_MS
const MAX_CYCLES = 8

describe('worker idles out while sweeps keep finding nothing to do', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('exits by itself although a hook keeps requesting a sweep of a project that has not drifted', async () => {
    const dir = gitRepoWithCommit()
    recordIndexedRoot(dir, globalDbPath())
    let nowMs = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    let cycles = 0
    let stopRequested = false
    // Each cycle moves the clock past the sweep window, so the hook's request is swept rather than held back.
    const shouldStopAfterHookRequest = (): boolean => {
      nowMs += STEP_MS
      cycles += 1
      if (cycles > MAX_CYCLES) stopRequested = true
      if (!stopRequested) appendReconcileRequest(dataDir(), dir)
      return stopRequested
    }
    await runWorkerLoop(dataDir(), 5, shouldStopAfterHookRequest, { pidFileGraceMs: DAY_MS, idleExitMs: IDLE_EXIT_MS })

    expect(stopRequested, 'the loop only ended because the test asked it to stop: empty sweeps kept it busy').toBe(false)
  }, 40_000)

  it('exits by itself although a hook keeps requesting a sweep of a project that has drifted', async () => {
    const dir = gitRepoWithCommit()
    // a.txt now differs from the committed copy, so this project has drifted.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n')
    recordIndexedRoot(dir, globalDbPath())
    let nowMs = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    let cycles = 0
    let stopRequested = false
    // Each cycle moves the clock past the sweep window, so the hook's request is swept rather than held back.
    const shouldStopAfterHookRequest = (): boolean => {
      nowMs += STEP_MS
      cycles += 1
      if (cycles > MAX_CYCLES) stopRequested = true
      if (!stopRequested) appendReconcileRequest(dataDir(), dir)
      return stopRequested
    }
    await runWorkerLoop(dataDir(), 5, shouldStopAfterHookRequest, { pidFileGraceMs: DAY_MS, idleExitMs: IDLE_EXIT_MS })

    expect(stopRequested, 'the loop only ended because the test asked it to stop: empty sweeps kept it busy').toBe(false)
  }, 40_000)
})
