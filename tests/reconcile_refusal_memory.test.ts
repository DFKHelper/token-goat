// FORMAT-DERIVED: git's `rev-parse --show-toplevel` answer is { exitCode: 128 } outside a repository and { exitCode: 0, stdout: <top> } inside one, as src/util.ts::runGitAsyncLazy returns it and the sibling reconcile_requests_git_timeout_backoff.test.ts mocks it. The clock is the drain's injected `clock` argument; the counts are git calls.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { runGitAsyncLazy, reconcileProjectWith } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

const NOT_A_REPOSITORY = { unfinished: false, exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }
const MINUTE_MS = 60_000
const T0 = Date.UTC(2026, 0, 1)

let dataDir = ''
const made: string[] = []

function folder(withFile = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refusal-memory-'))
  if (withFile) fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1\n')
  made.push(dir)
  return dir
}

beforeEach(async () => {
  vi.resetModules()
  runGitAsyncLazy.mockReset()
  reconcileProjectWith.mockReset()
  reconcileProjectWith.mockReturnValue({ enqueued: 0, scanned: 0, gitTimedOut: false, budgetExhausted: false, cursorSaved: false })
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refusal-memory-data-'))
  made.push(dataDir)
  const { getDb } = await import('../src/db.js')
  getDb(path.join(dataDir, 'global.db'))
})

afterEach(async () => {
  const { closeAllDbs } = await import('../src/db.js')
  closeAllDbs()
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

async function drain(clockMs: number): Promise<string> {
  const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
  const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
  const logPath = workerErrorLogPath(dataDir)
  const before = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').length : 0
  await drainReconcileRequestsAsync(dataDir, undefined, clockMs)
  return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(before) : ''
}

async function request(project: string): Promise<void> {
  const { appendReconcileRequest } = await import('../src/dirty_queue.js')
  appendReconcileRequest(dataDir, project)
}

describe('a refused reconcile request is remembered for a few minutes', () => {
  it('costs no git call and no log line the second time for a folder in no repository', async () => {
    runGitAsyncLazy.mockResolvedValue(NOT_A_REPOSITORY)
    const project = folder()
    await request(project)
    expect(await drain(T0)).toMatch(/dropped, git names no repository there/)
    await request(project)
    const second = await drain(T0 + MINUTE_MS)
    expect(runGitAsyncLazy, 'git was asked once for two requests').toHaveBeenCalledTimes(1)
    expect(second, 'the second refusal writes no log line').toBe('')
  })

  it('costs no second git call for a repository that was not indexed on purpose', async () => {
    const project = folder()
    runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
    await request(project)
    expect(await drain(T0)).toMatch(/was not indexed on purpose/)
    await request(project)
    expect(await drain(T0 + MINUTE_MS)).toBe('')
    expect(runGitAsyncLazy).toHaveBeenCalledTimes(1)
  })

  it('asks git again once the memory has expired', async () => {
    runGitAsyncLazy.mockResolvedValue(NOT_A_REPOSITORY)
    const project = folder()
    await request(project)
    await drain(T0)
    await request(project)
    await drain(T0 + 30 * MINUTE_MS)
    expect(runGitAsyncLazy).toHaveBeenCalledTimes(2)
  })

  it('sweeps a folder at its next request when it was indexed on purpose in between', async () => {
    runGitAsyncLazy.mockResolvedValue(NOT_A_REPOSITORY)
    const project = folder()
    await request(project)
    expect(await drain(T0)).toMatch(/dropped, git names no repository there/)
    const { recordIndexedRoot } = await import('../src/indexed_roots.js')
    recordIndexedRoot(project, path.join(dataDir, 'global.db'))
    await request(project)
    const second = await drain(T0 + MINUTE_MS)
    expect(runGitAsyncLazy, 'the remembered refusal is not trusted once the indexed roots changed').toHaveBeenCalledTimes(2)
    expect(second).not.toMatch(/dropped/)
    expect(reconcileProjectWith, 'the folder is swept').toHaveBeenCalledTimes(1)
  })

  it('never remembers a git timeout as a refusal', async () => {
    const project = folder()
    runGitAsyncLazy.mockResolvedValueOnce({ unfinished: true, exitCode: null, stdout: '', stderr: '' })
    runGitAsyncLazy.mockResolvedValue(NOT_A_REPOSITORY)
    await request(project)
    expect(await drain(T0)).toMatch(/git did not answer in time/)
    for (let i = 0; i < 3; i++) await drain(T0 + MINUTE_MS)
    expect(runGitAsyncLazy.mock.calls.length, 'the timed-out folder was asked again, not held as refused').toBeGreaterThanOrEqual(2)
  })

  it('keeps its memory bounded, evicting the oldest refusal first', async () => {
    runGitAsyncLazy.mockResolvedValue(NOT_A_REPOSITORY)
    const projects = Array.from({ length: 300 }, (_, i) => path.join(dataDir, `no-repo-${i}`))
    for (const project of projects) {
      fs.mkdirSync(project)
      await request(project)
    }
    await drain(T0)
    expect(runGitAsyncLazy).toHaveBeenCalledTimes(300)
    await request(projects[299] as string)
    await request(projects[0] as string)
    await drain(T0 + MINUTE_MS)
    expect(runGitAsyncLazy, 'the newest refusal is remembered, the oldest was evicted').toHaveBeenCalledTimes(301)
  })
})
