// HAND-DERIVED: wait after failure k is min(2^(k-1), 8) cycles; attempts fall on 1, 3, 6, 11, 20, 29.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as DirtyQueue from '../src/dirty_queue.js'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy, reconcileProjectWith, fullDisk } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn(), fullDisk: { on: false } }))
// A full disk as node:fs shows it: opening for write empties the file, then the write fails.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const noSpace = (): never => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
  const writeFileSync: typeof fs.writeFileSync = (file, data, options) => {
    if (!fullDisk.on || !String(file).includes('.draining')) return actual.writeFileSync(file, data, options)
    actual.writeFileSync(file, '')
    noSpace()
  }
  const writeSync = ((...args: Parameters<typeof fs.writeSync>) => (fullDisk.on ? noSpace() : actual.writeSync(...args))) as typeof fs.writeSync
  return { ...actual, writeFileSync, writeSync }
})
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync: async () => [] }))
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
    reconcileProjectWith.mockReset()
    fullDisk.on = false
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

  it('keeps the retry entry of a project that left the queue, so its next request waits out the back-off', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { reconcileRequestPathFor } = await import('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      for (let cycle = 1; cycle <= 6; cycle++) await drainReconcileRequestsAsync(dataDir)
      expect(runGitAsyncLazy.mock.calls.length).toBe(3)
      // The project leaves the queue; cycle 7 drains another request.
      fs.rmSync(reconcileRequestPathFor(dataDir), { force: true })
      appendReconcileRequest(dataDir, path.join(dataDir, 'gone'))
      await drainReconcileRequestsAsync(dataDir)
      // The wait written at cycle 6 holds the project through cycle 10, so it is attempted at cycle 11.
      fs.rmSync(reconcileRequestPathFor(dataDir), { force: true })
      appendReconcileRequest(dataDir, project)
      const attempted: number[] = []
      for (let cycle = 8; cycle <= 11; cycle++) {
        const before = runGitAsyncLazy.mock.calls.length
        await drainReconcileRequestsAsync(dataDir)
        if (runGitAsyncLazy.mock.calls.length > before) attempted.push(cycle)
      }
      expect(attempted).toEqual([11])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('retries 2, 3, 5, 9, 9 cycles after each timeout, then drops the request at the sixth', async () => {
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
      const dropped = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('dropped after 6 consecutive git failures to answer'))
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
      // Neither put-back reached the live file, so the request stays in the claim; the live file holds only the line the second append wrote.
      expect(queue.parseReconcileRequests(fs.readFileSync(`${reconcileRequestPathFor(dataDir)}.draining`, 'utf8'))).toEqual([project])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  // HAND-DERIVED: a request line is one JSON string per line (parseReconcileRequests in src/dirty_queue.ts); the claim is the live path plus .draining.
  it('keeps the claim when the queue file would not take a held request back', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const queue = await import('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      vi.mocked(queue.appendReconcileRequest).mockReturnValueOnce(false)
      await drainReconcileRequestsAsync(dataDir)
      const claim = `${reconcileRequestPathFor(dataDir)}.draining`
      expect(queue.parseReconcileRequests(fs.readFileSync(claim, 'utf8'))).toEqual([project])
      vi.mocked(queue.appendReconcileRequest).mockImplementationOnce(() => {
        throw new Error('queue file is locked')
      })
      await drainReconcileRequestsAsync(dataDir)
      expect(queue.parseReconcileRequests(fs.readFileSync(claim, 'utf8'))).toEqual([project])
      // The next cycle puts the request back for real and only then lets the claim go.
      await drainReconcileRequestsAsync(dataDir)
      expect(fs.existsSync(claim)).toBe(false)
      expect(queue.parseReconcileRequests(fs.readFileSync(reconcileRequestPathFor(dataDir), 'utf8'))).toEqual([project])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('leaves only the refused request in the claim, not the one that was put back', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const queue = await import('../src/dirty_queue.js')
    const real = await vi.importActual<typeof DirtyQueue>('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const first = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-first-'))
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-second-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, first)
      appendReconcileRequest(dataDir, second)
      vi.mocked(queue.appendReconcileRequest).mockImplementationOnce((dir, project) => real.appendReconcileRequest(dir, project))
      vi.mocked(queue.appendReconcileRequest).mockReturnValueOnce(false)
      await drainReconcileRequestsAsync(dataDir)
      const claim = `${reconcileRequestPathFor(dataDir)}.draining`
      expect(queue.parseReconcileRequests(fs.readFileSync(claim, 'utf8'))).toEqual([second])
      expect(queue.parseReconcileRequests(fs.readFileSync(reconcileRequestPathFor(dataDir), 'utf8'))).toEqual([first])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(first, { recursive: true, force: true })
      fs.rmSync(second, { recursive: true, force: true })
    }
  })

  it('keeps the whole claim when a full disk refuses both the put-back and the shorter claim', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const queue = await import('../src/dirty_queue.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      vi.mocked(queue.appendReconcileRequest).mockImplementationOnce(() => {
        fullDisk.on = true
        return false
      })
      await drainReconcileRequestsAsync(dataDir)
      fullDisk.on = false
      expect(queue.parseReconcileRequests(fs.readFileSync(`${reconcileRequestPathFor(dataDir)}.draining`, 'utf8'))).toEqual([project])
    } finally {
      fullDisk.on = false
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('spends one git attempt on each request after the drop, and logs the drop once', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      appendReconcileRequest(dataDir, project)
      for (let cycle = 1; cycle <= 29; cycle++) await drainReconcileRequestsAsync(dataDir)
      expect(runGitAsyncLazy.mock.calls.length).toBe(6)
      // Three separate requests for the same hung repository, each drained on its own.
      for (let arrival = 1; arrival <= 3; arrival++) {
        appendReconcileRequest(dataDir, project)
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `request ${arrival} after the drop leaves no queue line`).toBe(false)
      }
      expect(runGitAsyncLazy.mock.calls.length, 'six attempts to the drop, then one attempt per later request').toBe(9)
      const dropped = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('dropped after 6 consecutive git failures to answer'))
      expect(dropped).toHaveLength(1)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('ends a streak when git answers, so the next timeout starts a new count', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    try {
      let attempts = 0
      runGitAsyncLazy.mockImplementation(async () => {
        attempts += 1
        // The sixth attempt, at cycle 29, gets an answer: git does not know the directory.
        if (attempts === 6) return { unfinished: false, exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }
        return { unfinished: true, exitCode: null, stdout: '', stderr: '' }
      })
      appendReconcileRequest(dataDir, project)
      for (let cycle = 1; cycle <= 29; cycle++) await drainReconcileRequestsAsync(dataDir)
      expect(attempts).toBe(6)
      appendReconcileRequest(dataDir, project)
      await drainReconcileRequestsAsync(dataDir)
      // A fresh streak: its first timeout is held for a retry, not dropped.
      const lines = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes(project))
      expect(lines[lines.length - 1]).toContain('git did not answer in time, retrying after 1 more cycle')
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('keeps the newest 256 repositories: the 257th evicts the oldest counter, which then starts a fresh streak', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    try {
      const repos = Array.from({ length: 257 }, (_, i) => path.join(dataDir, `repo-${i}`))
      for (const repo of repos) fs.mkdirSync(repo)
      runGitAsyncLazy.mockResolvedValue({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
      // Cycle 1: 256 repositories time out once each, so all 256 counters are kept and none is evicted.
      for (const repo of repos.slice(0, 256)) appendReconcileRequest(dataDir, repo)
      await drainReconcileRequestsAsync(dataDir)
      // Cycle 2: repo-256 evicts repo-0 (the oldest) before repo-0 is read; repo-1 is still held.
      fs.rmSync(reconcileRequestPathFor(dataDir), { force: true })
      for (const repo of [repos[1], repos[256], repos[0]]) appendReconcileRequest(dataDir, repo)
      const before = runGitAsyncLazy.mock.calls.length
      await drainReconcileRequestsAsync(dataDir)
      const cwds = runGitAsyncLazy.mock.calls.slice(before).map((call) => (call[1] as { cwd: string }).cwd)
      expect(cwds, 'repo-1 is held, repo-256 is attempted, and the evicted repo-0 starts a fresh streak').toEqual([repos[256], repos[0]])
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('drops a request whose listing times out six times in a row, with one drop line naming the repository', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    let nowMs = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockReturnValue({ scanned: 0, enqueued: 0, gitTimedOut: true, budgetExhausted: false })
      appendReconcileRequest(dataDir, project)
      for (let cycle = 1; cycle <= 6; cycle++) {
        nowMs += 31_000 // past the 30 s sweep window, so each cycle lists the repository again
        await drainReconcileRequestsAsync(dataDir)
      }
      expect(reconcileProjectWith).toHaveBeenCalledTimes(6)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the sixth listing drops the request').toBe(false)
      const dropped = fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('dropped after 6 consecutive git failures to answer listing'))
      expect(dropped).toHaveLength(1)
      expect(dropped[0]).toContain(project)
      // A later arrival: the window has passed, so it is listed once more, with no second drop line.
      appendReconcileRequest(dataDir, project)
      nowMs += 31_000
      await drainReconcileRequestsAsync(dataDir)
      expect(reconcileProjectWith, 'an arrival after the drop is listed once more').toHaveBeenCalledTimes(7)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'an arrival after the drop is dropped again').toBe(false)
      expect(fs.readFileSync(workerErrorLogPath(dataDir), 'utf8').split('\n').filter((line) => line.includes('consecutive git failures to answer listing'))).toHaveLength(1)
    } finally {
      clock.mockRestore()
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('keeps a listing cut short by its budget queued through five sweeps with no saved progress, then drops it', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-backoff-project-'))
    let nowMs = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    const sweeps = async (count: number): Promise<void> => {
      for (let cycle = 1; cycle <= count; cycle++) {
        nowMs += 31_000
        await drainReconcileRequestsAsync(dataDir)
      }
    }
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockReturnValue({ scanned: 0, enqueued: 0, gitTimedOut: false, budgetExhausted: true })
      appendReconcileRequest(dataDir, project)
      await sweeps(5)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(5)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'five cut-short sweeps that saved no progress stay queued').toBe(true)
      reconcileProjectWith.mockReturnValue({ scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: true, cursorSaved: true })
      await sweeps(1)
      reconcileProjectWith.mockReturnValue({ scanned: 0, enqueued: 0, gitTimedOut: false, budgetExhausted: true })
      await sweeps(5)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(11)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'a sweep that saved progress resets the count, so five more stay queued').toBe(true)
      await sweeps(1)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(12)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the sixth cut in a row that saved no progress drops the request').toBe(false)
    } finally {
      clock.mockRestore()
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
