// HAND-DERIVED: a failed sweep waits a stored, growing time before its next try, so a lock held for seconds does not use all five tries; the time is passed in, nothing waits.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy, reconcileProjectWith, listTrackedFilesAsync } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn(), listTrackedFilesAsync: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

const POLL_MS = 2_000
const T0 = 1_800_000_000_000
const dirs: string[] = []

function tmp(label: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `reconcile-spacing-${label}-`))
  dirs.push(d)
  return d
}

beforeEach(() => {
  vi.resetModules()
  runGitAsyncLazy.mockReset()
  reconcileProjectWith.mockReset()
  listTrackedFilesAsync.mockReset()
})

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

async function loadDrain(): Promise<(dir: string, outcome: undefined, nowMs: number) => Promise<number>> {
  const mod = await import('../src/reconcile_requests.js')
  return mod.drainReconcileRequestsAsync
}

function gitAnswersWith(project: string): void {
  runGitAsyncLazy.mockImplementation((_args: string[], opts: { cwd: string }) => Promise.resolve({ unfinished: false, exitCode: 0, stdout: `${opts.cwd === project ? project : opts.cwd}\n`, stderr: '' }))
}

describe('failed sweep spacing', () => {
  it('does not retry a failed sweep on the polls that follow it', async () => {
    const dataDir = tmp('data')
    const project = tmp('project')
    gitAnswersWith(project)
    reconcileProjectWith.mockImplementation(() => {
      throw new Error('EBUSY')
    })
    appendReconcileRequest(dataDir, project)
    const drain = await loadDrain()
    for (let poll = 0; poll < 10; poll++) await drain(dataDir, undefined, T0 + poll * POLL_MS)
    expect(reconcileProjectWith, 'ten polls in twenty seconds make one try').toHaveBeenCalledTimes(1)
    expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the request is still queued').toBe(true)
  })

  it('spreads the five tries over at least five minutes before the request is dropped', async () => {
    const dataDir = tmp('data')
    const project = tmp('project')
    gitAnswersWith(project)
    const triedAt: number[] = []
    reconcileProjectWith.mockImplementation(() => {
      triedAt.push(clock)
      throw new Error('EBUSY')
    })
    appendReconcileRequest(dataDir, project)
    const drain = await loadDrain()
    let clock = T0
    for (; clock < T0 + 3_600_000 && fs.existsSync(reconcileRequestPathFor(dataDir)); clock += POLL_MS) await drain(dataDir, undefined, clock)
    expect(triedAt).toHaveLength(5)
    expect(triedAt[4]! - triedAt[0]!, 'the first and last try are minutes apart').toBeGreaterThanOrEqual(300_000)
    expect(fs.existsSync(reconcileRequestPathFor(dataDir))).toBe(false)
  })

  it('keeps sweeping other projects while one waits out its spacing', async () => {
    const dataDir = tmp('data')
    const failing = tmp('failing')
    const healthy = tmp('healthy')
    gitAnswersWith(failing)
    reconcileProjectWith.mockImplementation((ctx: { cwd: string }) => {
      if (ctx.cwd === failing) throw new Error('EBUSY')
      return { scanned: 1, enqueued: 0, gitTimedOut: false, budgetExhausted: false }
    })
    appendReconcileRequest(dataDir, failing)
    const drain = await loadDrain()
    await drain(dataDir, undefined, T0)
    const callsAfterFirst = reconcileProjectWith.mock.calls.length
    appendReconcileRequest(dataDir, healthy)
    await drain(dataDir, undefined, T0 + POLL_MS)
    const roots = reconcileProjectWith.mock.calls.slice(callsAfterFirst).map((call) => String((call[0] as { cwd: string }).cwd))
    expect(roots.some((r) => r.includes('healthy'))).toBe(true)
    expect(roots.some((r) => r.includes('failing')), 'the waiting project is not swept again yet').toBe(false)
  })

  it('does not hold a request for good when the stored time lies far in the future', async () => {
    const dataDir = tmp('data')
    const project = tmp('project')
    gitAnswersWith(project)
    reconcileProjectWith.mockImplementation(() => {
      throw new Error('EBUSY')
    })
    appendReconcileRequest(dataDir, project)
    const drain = await loadDrain()
    await drain(dataDir, undefined, T0)
    const triesFile = `${reconcileRequestPathFor(dataDir)}.tries`
    const stored = JSON.parse(fs.readFileSync(triesFile, 'utf8')) as Record<string, { n: number; notBeforeMs: number }>
    for (const key of Object.keys(stored)) stored[key] = { n: stored[key]!.n, notBeforeMs: T0 + 400 * 86_400_000 }
    fs.writeFileSync(triesFile, JSON.stringify(stored))
    reconcileProjectWith.mockClear()
    await drain(dataDir, undefined, T0 + POLL_MS)
    expect(reconcileProjectWith, 'a not-before a year out is a moved clock, not a wait').toHaveBeenCalledTimes(1)
  })
})
