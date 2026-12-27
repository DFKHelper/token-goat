// HAND-DERIVED: a git that does not answer holds a request for min(2^(k-1), 8) cycles after failure k; the first failure's own git call is work, the cycles it waits are not.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn() }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

describe('a reconcile request held for its retry spacing', () => {
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
  })

  it('is not busy work while it waits, so the worker loop rests and the spaced retries last', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-held-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-held-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      const attempt = { busy: 0, queued: 0 }
      await drainReconcileRequestsAsync(dataDir, attempt)
      expect(attempt.busy, 'the attempt that timed out is work').toBe(1)

      const held: { busy: number; queued: number; held?: number } = { busy: 0, queued: 0 }
      const callsBefore = runGitAsyncLazy.mock.calls.length
      await drainReconcileRequestsAsync(dataDir, held)

      expect(runGitAsyncLazy.mock.calls.length, 'calibration: the held cycle ran no git').toBe(callsBefore)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'calibration: the held request is back in the file').toBe(true)
      expect(held.busy, 'a request that only waits is not busy').toBe(0)
      expect(held.held, 'it is reported as held, so the worker stays up for it').toBe(1)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
