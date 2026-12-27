// HAND-DERIVED: a sweep that throws (lock held, disk full) puts its request back; the fifth failed try in a row, counted on disk across restarts, drops it and logs it.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'

const { runGitAsyncLazy, reconcileProjectWith, listTrackedFilesAsync } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn(), listTrackedFilesAsync: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

// The fifth failed try drops the request (src/reconcile_requests.ts, FAILED_SWEEP_DROP_AFTER).
const TRIES = 5
// Each drain is an hour after the last, so the spacing between failed tries has always passed.
const HOUR_MS = 3_600_000
let clockMs = 1_800_000_000_000

describe('drainReconcileRequestsAsync failed sweeps', () => {
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
    reconcileProjectWith.mockReset()
    listTrackedFilesAsync.mockReset()
  })

  it('puts a request whose sweep threw back, and drops it with a log line at the fifth try even across restarts', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-retry-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-retry-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockImplementation(() => {
        throw new Error('ENOSPC: no space left')
      })
      appendReconcileRequest(dataDir, project)
      for (let attempt = 1; attempt < TRIES; attempt++) {
        // A fresh module per drain is a restarted daemon: the count must come from disk.
        vi.resetModules()
        const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
        await drainReconcileRequestsAsync(dataDir, undefined, (clockMs += HOUR_MS))
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `try ${attempt}: a failed sweep keeps its request queued`).toBe(true)
      }
      vi.resetModules()
      const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
      await drainReconcileRequestsAsync(dataDir, undefined, (clockMs += HOUR_MS))
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the fifth failed try drops the request').toBe(false)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(TRIES)
      expect(fs.readFileSync(workerErrorLogPath(dataDir), 'utf8')).toMatch(/gave up after 5 failed tries/)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('forgets the failed tries once a sweep completes', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-retry-ok-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-retry-ok-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      appendReconcileRequest(dataDir, project)
      reconcileProjectWith.mockImplementation(() => {
        throw new Error('EBUSY')
      })
      for (let i = 0; i < TRIES - 1; i++) {
        vi.resetModules()
        const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
        await drainReconcileRequestsAsync(dataDir, undefined, (clockMs += HOUR_MS))
      }
      reconcileProjectWith.mockReturnValue({ scanned: 1, enqueued: 0, gitTimedOut: false, budgetExhausted: false })
      vi.resetModules()
      const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
      await drainReconcileRequestsAsync(dataDir, undefined, (clockMs += HOUR_MS))
      expect(fs.existsSync(reconcileRequestPathFor(dataDir))).toBe(false)
      reconcileProjectWith.mockImplementation(() => {
        throw new Error('EBUSY')
      })
      appendReconcileRequest(dataDir, project)
      vi.resetModules()
      const again = await import('../src/reconcile_requests.js')
      await again.drainReconcileRequestsAsync(dataDir, undefined, (clockMs += HOUR_MS))
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'a new request starts with a clean count').toBe(true)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
