// HAND-DERIVED: wait after failure k is min(2^(k-1), 8) cycles; attempts fall on 1, 3, 6, 11, 20, 29.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest } from '../src/dirty_queue.js'

const { runGitAsyncLazy } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn() }))
vi.mock('../src/util.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runGitAsyncLazy,
}))

describe('drainReconcileRequestsAsync git-timeout backoff', () => {
  // drainCycle and gitTimeoutRetry are module state; each row loads a fresh module instance.
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
  })

  it('waits 1, 2, 4, then 8 cycles between git retries of a timed-out project', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      const attemptCycles: number[] = []
      for (let cycle = 1; cycle <= 30; cycle++) {
        const before = runGitAsyncLazy.mock.calls.length
        await drainReconcileRequestsAsync(dataDir)
        if (runGitAsyncLazy.mock.calls.length > before) attemptCycles.push(cycle)
      }
      expect(attemptCycles).toEqual([1, 3, 6, 11, 20, 29])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
