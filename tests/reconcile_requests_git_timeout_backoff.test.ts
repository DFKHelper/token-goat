// HAND-DERIVED: wait after failure k is min(2^(k-1), 8) cycles; attempts fall on 1, 3, 6, 11, 20, 29.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn() }))
vi.mock('../src/util.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runGitAsyncLazy,
}))
vi.mock('../src/dirty_queue.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, appendReconcileRequest: vi.fn(actual.appendReconcileRequest as typeof appendReconcileRequest) }
})

describe('drainReconcileRequestsAsync git-timeout backoff', () => {
  // drainCycle and gitTimeoutRetry are module state; each row loads a fresh module instance.
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
  })

  it('words the retry wait in the singular for one cycle and the plural after it', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      // Cycle 1 fails and waits one cycle (singular); cycle 3 fails again and waits two (plural).
      for (let cycle = 1; cycle <= 3; cycle++) await drainReconcileRequestsAsync(dataDir)
      const log = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8')
      expect(log).toMatch(/retrying after 1 more cycle\b/)
      expect(log).toContain('retrying after 2 more cycles')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('drops the retry entry of a project that left the queue', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { reconcileRequestPathFor } = await import('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      for (let cycle = 1; cycle <= 6; cycle++) await drainReconcileRequestsAsync(dataDir)
      expect(runGitAsyncLazy.mock.calls.length).toBe(3)
      // The project leaves the queue; cycle 7 drains another request and prunes its retry entry.
      fs.rmSync(reconcileRequestPathFor(dataDir), { force: true })
      appendReconcileRequest(dataDir, path.join(dataDir, 'gone'))
      await drainReconcileRequestsAsync(dataDir)
      // Cycle 8 re-queues the project: pruned, it is attempted at once rather than held until cycle 11.
      fs.rmSync(reconcileRequestPathFor(dataDir), { force: true })
      appendReconcileRequest(dataDir, project)
      const before = runGitAsyncLazy.mock.calls.length
      await drainReconcileRequestsAsync(dataDir)
      expect(runGitAsyncLazy.mock.calls.length - before).toBe(1)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('waits 1, 2, 4, 8, 8 cycles between git retries, then drops the request at the sixth timeout', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      const attemptCycles: number[] = []
      for (let cycle = 1; cycle <= 40; cycle++) {
        const before = runGitAsyncLazy.mock.calls.length
        await drainReconcileRequestsAsync(dataDir)
        if (runGitAsyncLazy.mock.calls.length > before) attemptCycles.push(cycle)
      }
      expect(attemptCycles).toEqual([1, 3, 6, 11, 20, 29])
      // The sixth attempt, at cycle 29, drops the request; the wait would have retried at cycle 38.
      expect(fs.existsSync(reconcileRequestPathFor(dataDir))).toBe(false)
      const dropped = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('dropped after 6 consecutive git timeouts'))
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain(project)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('logs a held request the queue would not take back, once per refusal', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const queue = await import('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      vi.mocked(queue.appendReconcileRequest).mockReturnValueOnce(false)
      await drainReconcileRequestsAsync(dataDir)
      appendReconcileRequest(dataDir, project)
      vi.mocked(queue.appendReconcileRequest).mockImplementationOnce(() => {
        throw new Error('queue file is locked')
      })
      await drainReconcileRequestsAsync(dataDir)
      const failed = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('requeue failed'))
      expect(failed).toHaveLength(2)
      expect(failed[0]).toContain('the queue file did not take the line')
      expect(failed[1]).toContain('queue file is locked')
      expect(fs.existsSync(reconcileRequestPathFor(dataDir))).toBe(false)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
