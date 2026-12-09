// HAND-DERIVED: six budget cuts with no saved cursor drop a request; a cut that saves one never does.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'

const { runGitAsyncLazy, reconcileProjectWith, listTrackedFilesAsync } = vi.hoisted(() => ({ runGitAsyncLazy: vi.fn(), reconcileProjectWith: vi.fn(), listTrackedFilesAsync: vi.fn() }))
vi.mock('../src/reconcile.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), reconcileProjectWith }))
vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/repomap.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listTrackedFilesAsync }))
vi.mock('../src/util.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), runGitAsyncLazy }))

// Budget cuts that save a resume point are progress: twenty in a row keep the request queued.
const PROGRESSING_CUTS = 20
// The sixth budget cut in a row that saves no resume point drops the request (src/reconcile_requests.ts).
const NO_PROGRESS_CUTS = 6

describe('drainReconcileRequestsAsync budget-cut progress', () => {
  // Module state is per instance; each row loads a fresh module.
  beforeEach(() => {
    vi.resetModules()
    runGitAsyncLazy.mockReset()
    reconcileProjectWith.mockReset()
    listTrackedFilesAsync.mockReset()
  })

  it('keeps a progressing request queued through twenty budget cuts, then clears it on the first sweep that completes', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-budget-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-budget-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockReturnValue({ scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: true, cursorSaved: true })
      appendReconcileRequest(dataDir, project)
      for (let drain = 1; drain <= PROGRESSING_CUTS; drain++) {
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `drain ${drain}: a budget cut that saved progress keeps the request queued`).toBe(true)
      }
      expect(reconcileProjectWith).toHaveBeenCalledTimes(PROGRESSING_CUTS)
      reconcileProjectWith.mockReturnValue({ scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: false })
      await drainReconcileRequestsAsync(dataDir)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the first sweep that completes clears the request').toBe(false)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('drops a request at the sixth consecutive budget cut that saves no resume point', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-noprogress-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-noprogress-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      reconcileProjectWith.mockReturnValue({ scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: true, cursorSaved: false })
      appendReconcileRequest(dataDir, project)
      for (let drain = 1; drain < NO_PROGRESS_CUTS; drain++) {
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `drain ${drain}: a cut that saved nothing stays queued`).toBe(true)
      }
      await drainReconcileRequestsAsync(dataDir)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the sixth consecutive cut that saved nothing drops the request').toBe(false)
      expect(reconcileProjectWith).toHaveBeenCalledTimes(NO_PROGRESS_CUTS)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('never drops a request whose budget cuts alternate progress and no progress across twenty drains', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-alternate-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-alternate-project-'))
    try {
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      let cut = 0
      reconcileProjectWith.mockImplementation(() => {
        cut += 1
        return { scanned: 3, enqueued: 0, gitTimedOut: false, budgetExhausted: true, cursorSaved: cut % 2 === 0 }
      })
      appendReconcileRequest(dataDir, project)
      for (let drain = 1; drain <= PROGRESSING_CUTS; drain++) {
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `drain ${drain}: each saved progress resets the count`).toBe(true)
      }
      expect(reconcileProjectWith).toHaveBeenCalledTimes(PROGRESSING_CUTS)
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it('drops a request whose real cursor write keeps failing, at the sixth budget cut', async () => {
    const { drainReconcileRequestsAsync } = await import('../src/reconcile_requests.js')
    const actual = await vi.importActual<{ reconcileProjectWith: (...args: unknown[]) => unknown }>('../src/reconcile.js')
    const { closeDb, getDb } = await import('../src/db.js')
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-cursor-data-'))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-cursor-project-'))
    const dbPath = path.join(dataDir, 'global.db')
    // Each clock read advances a minute, so the 1500 ms default budget is spent after the first file.
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000))
    try {
      // Only the cursor INSERT fails: the table still reads, so the sweep runs and saves no resume point.
      getDb(dbPath).exec("CREATE TRIGGER refuse_cursor_write BEFORE INSERT ON reconcile_cursor BEGIN SELECT RAISE(ABORT, 'cursor write refused'); END")
      fs.writeFileSync(path.join(project, 'a.ts'), 'export const a = 1\n')
      fs.writeFileSync(path.join(project, 'b.ts'), 'export const b = 2\n')
      runGitAsyncLazy.mockResolvedValue({ unfinished: false, exitCode: 0, stdout: `${project}\n`, stderr: '' })
      listTrackedFilesAsync.mockResolvedValue({ files: [path.join(project, 'a.ts'), path.join(project, 'b.ts')], timedOut: false })
      reconcileProjectWith.mockImplementation(actual.reconcileProjectWith)
      appendReconcileRequest(dataDir, project)
      for (let drain = 1; drain < NO_PROGRESS_CUTS; drain++) {
        await drainReconcileRequestsAsync(dataDir)
        expect(fs.existsSync(reconcileRequestPathFor(dataDir)), `drain ${drain}: a cut whose cursor write failed stays queued`).toBe(true)
      }
      await drainReconcileRequestsAsync(dataDir)
      expect(fs.existsSync(reconcileRequestPathFor(dataDir)), 'the sixth cut whose cursor write failed drops the request').toBe(false)
    } finally {
      clock.mockRestore()
      closeDb(dbPath)
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})
