// Provenance: HAND-DERIVED from the back-off arithmetic and a git stub that always times out.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'
import type { GitResult } from '../src/types.js'
import type * as util from '../src/util.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'

const git = vi.hoisted(() => ({ answer: (_args: readonly string[]): unknown => undefined as unknown }))
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof util>()
  return { ...actual, runGitAsyncLazy: async (args: string[]) => git.answer(args) }
})

const DAY_MS = 24 * 60 * 60 * 1000
const STEP_MS = 2_000
const IDLE_EXIT_MS = 10_000
const MAX_CYCLES = 80
const KILLED: GitResult = { stdout: '', stderr: 'spawnSync git ETIMEDOUT', exitCode: -1, unfinished: true, timedOut: true }
const REFUSED: GitResult = { stdout: '', stderr: 'fatal: not a git repository', unfinished: false, exitCode: 128 }

const made: string[] = []
function tempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  made.push(dir)
  return dir
}

afterEach(() => {
  closeAllDbs()
  vi.restoreAllMocks()
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('a held git-timeout request keeps the worker up until it is answered or dropped', () => {
  it('lets the worker idle-exit only after the sixth timeout drops the request', async () => {
    const data = tempDir('reconcile-held-data-')
    const project = tempDir('reconcile-held-project-')
    let revParseCalls = 0
    git.answer = (args) => {
      if (args[0] !== 'rev-parse') return REFUSED
      revParseCalls += 1
      return KILLED
    }
    let nowMs = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    appendReconcileRequest(data, project)
    let cycles = 0
    let stopRequested = false
    const shouldStop = (): boolean => {
      nowMs += STEP_MS
      cycles += 1
      if (cycles >= MAX_CYCLES) stopRequested = true
      return stopRequested
    }
    await runWorkerLoop(data, 5, shouldStop, { pidFileGraceMs: DAY_MS, idleExitMs: IDLE_EXIT_MS })
    expect(stopRequested, 'worker still running after MAX_CYCLES: held request not dropped').toBe(false)
    expect(revParseCalls).toBe(6)
    expect(fs.existsSync(reconcileRequestPathFor(data))).toBe(false)
    const dropped = fs.readFileSync(workerErrorLogPath(data), 'utf8').split('\n').filter((line) => line.includes('dropped after 6 consecutive git failures to answer'))
    expect(dropped).toHaveLength(1)
  }, 40_000)
})
