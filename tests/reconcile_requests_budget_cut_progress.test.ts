// HAND-DERIVED: a budget cut that scans no file keeps its request queued; no cap drops it.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy, reconcileProjectWith } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync: async () => [] }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

// The removed BUDGET_CUT_DROP_AFTER's value at 18797cd71 (src/reconcile_requests.ts).
const OLD_BUDGET_CUT_DROP_AFTER = 6

describe('drainReconcileRequestsAsync budget-cut progress', () => {
  // Module state is per instance; each row loads a fresh module.
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
    reconcileProjectWith.mockReset()
  })

  it('keeps a request queued past the old budget-cut limit, then clears it on the first sweep that completes', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-budget-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-budget-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockReturnValue({ scanned: 0, enqueued: 0, gitTimedOut: false, budgetExhausted: true })
      appendReconcileRequest(dataDir, project)
      for (let drain = 1; drain <= OLD_BUDGET_CUT_DROP_AFTER + 2; drain++) {
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `drain ${drain}: a budget cut with no file scanned keeps the request queued`).toBe(true)
      }
      expect(reconcileProjectWith).toHaveBeenCalledTimes(OLD_BUDGET_CUT_DROP_AFTER + 2)
      reconcileProjectWith.mockReturnValue({ scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: false })
      await drainReconcileRequestsAsync(dataDir)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the first sweep that completes clears the request').toBe(false)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
