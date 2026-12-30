// HAND-DERIVED: the base window is 30 s; each sweep that queued nothing doubles it (60 s, 120 s) and 120 s is the most.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest } from '../src/dirty_queue.js'
import type * as ReconcileRequests from '../src/reconcile_requests.js'

const { runGitAsyncLazy, reconcileProjectWith, readGitMark } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn(), readGitMark: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/reconcile_stamp.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), readGitMark }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync: async () => [] }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

const T0 = 1_000_000_000
const SECOND = 1000

function sweepResult(enqueued: number): Record<string, unknown> {
  return { scanned: 0, enqueued, gitTimedOut: false, budgetExhausted: false, cursorSaved: false }
}

describe('a quiet project is swept less often', () => {
  // The window state is module state; each row loads a fresh module instance.
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
    reconcileProjectWith.mockReset()
    readGitMark.mockReset()
    readGitMark.mockReturnValue('git:aaa:1')
  })

  async function harness(): Promise<{ sweepsAt: (secondsAfterStart: number | null, enqueued?: number) => Promise<number>; project: string; dataDir: string; mod: typeof ReconcileRequests; done: () => void }> {
    const mod = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-quiet-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-quiet-project-'))
    runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: project, stderr: '' })
    // Asks for a sweep at the given second (null: the real clock) and answers whether this call swept.
    const sweepsAt = async (seconds: number | null, enqueued = 0): Promise<number> => {
      reconcileProjectWith.mockReturnValue(sweepResult(enqueued))
      const before = reconcileProjectWith.mock.calls.length
      appendReconcileRequest(dataDir, project)
      if (seconds === null) await mod.drainReconcileRequestsAsync(dataDir)
      else await mod.drainReconcileRequestsAsync(dataDir, undefined, T0 + seconds * SECOND)
      return reconcileProjectWith.mock.calls.length - before
    }
    return {
      sweepsAt,
      project,
      dataDir,
      mod,
      done: () => {
        fs.rmSync(dataDir, { recursive: true, force: true })
        fs.rmSync(project, { recursive: true, force: true })
      },
    }
  }

  it('runs the real default path: a request sweeps, and a second one right after it is held', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(null)).toBe(1)
      expect(await h.sweepsAt(null)).toBe(0)
    } finally {
      h.done()
    }
  })

  it('doubles the window after each sweep that queued nothing, up to 2 minutes', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      // The first empty sweep makes the window 60 s: 31 s later is still held, 61 s later is due.
      expect(await h.sweepsAt(31)).toBe(0)
      expect(await h.sweepsAt(61)).toBe(1)
      // Now 120 s.
      expect(await h.sweepsAt(61 + 119)).toBe(0)
      expect(await h.sweepsAt(61 + 121)).toBe(1)
      // 240 s would be next; the cap keeps it at 120 s.
      expect(await h.sweepsAt(61 + 121 + 119)).toBe(0)
      expect(await h.sweepsAt(61 + 121 + 121)).toBe(1)
      expect(await h.sweepsAt(61 + 121 + 121 + 121)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('goes back to the base window after a sweep that queued something', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      expect(await h.sweepsAt(61, 3)).toBe(1)
      expect(await h.sweepsAt(61 + 31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('ends the longer window when a named edit arrives for the project', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      expect(await h.sweepsAt(31)).toBe(0)
      h.mod.resetSweepWindow(h.dataDir, h.project)
      expect(await h.sweepsAt(31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('ends the longer window when the repository moved to another commit', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      expect(await h.sweepsAt(31)).toBe(0)
      readGitMark.mockReturnValue('git:bbb:2')
      expect(await h.sweepsAt(31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('does not note a commit reached during the sweep as already swept', async () => {
    const h = await harness()
    try {
      // The repository moves to another commit while the sweep runs; the mark stored for the window is the one read before it.
      reconcileProjectWith.mockImplementation(() => {
        readGitMark.mockReturnValue('git:bbb:2')
        return sweepResult(0)
      })
      appendReconcileRequest(h.dataDir, h.project)
      await h.mod.drainReconcileRequestsAsync(h.dataDir, undefined, T0)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(1)
      reconcileProjectWith.mockReset()
      // 31 s later the longer 60 s window would still hold; the moved commit ends it, so the sweep runs.
      expect(await h.sweepsAt(31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('still holds a burst inside the base window after a branch change', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      readGitMark.mockReturnValue('git:bbb:2')
      expect(await h.sweepsAt(5)).toBe(0)
    } finally {
      h.done()
    }
  })
  it('keeps the base window for a repository whose git mark cannot be read', async () => {
    readGitMark.mockReturnValue(null)
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      expect(await h.sweepsAt(29)).toBe(0)
      expect(await h.sweepsAt(31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('falls back to the base window when the mark becomes unreadable after a quiet sweep', async () => {
    const h = await harness()
    try {
      expect(await h.sweepsAt(0)).toBe(1)
      expect(await h.sweepsAt(31)).toBe(0)
      readGitMark.mockReturnValue(null)
      expect(await h.sweepsAt(31)).toBe(1)
    } finally {
      h.done()
    }
  })

  it('counts the window from the end of a sweep that took 40 seconds, and sweeps a root asked for twice once', async () => {
    const h = await harness()
    try {
      let now = T0
      const clock = (): number => now
      reconcileProjectWith.mockImplementation(() => {
        now += 40 * SECOND
        return sweepResult(1)
      })
      appendReconcileRequest(h.dataDir, h.project)
      appendReconcileRequest(h.dataDir, h.project)
      await h.mod.drainReconcileRequestsAsync(h.dataDir, undefined, clock)
      expect(reconcileProjectWith.mock.calls.length, 'a root asked for twice in one drain is swept once').toBe(1)
      // The sweep ended at 40 s; a request right after it, and one 29 s after the end, are held.
      appendReconcileRequest(h.dataDir, h.project)
      await h.mod.drainReconcileRequestsAsync(h.dataDir, undefined, clock)
      expect(reconcileProjectWith.mock.calls.length, 'a request right after a slow sweep is held for the window counted from its end').toBe(1)
      now += 29 * SECOND
      appendReconcileRequest(h.dataDir, h.project)
      await h.mod.drainReconcileRequestsAsync(h.dataDir, undefined, clock)
      expect(reconcileProjectWith.mock.calls.length, 'still inside the window 29 s after the end').toBe(1)
      now += 2 * SECOND
      appendReconcileRequest(h.dataDir, h.project)
      await h.mod.drainReconcileRequestsAsync(h.dataDir, undefined, clock)
      expect(reconcileProjectWith.mock.calls.length, 'the window has passed 31 s after the end').toBe(2)
    } finally {
      h.done()
    }
  })
})
