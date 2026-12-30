/** A save kept in memory because another live process held the session lock must still reach disk with the next save, even when the process loaded again in between. The load used to take its baselines from the merged view (disk plus the kept entries), so the next save read the kept reads as already on disk and dropped them. Nothing here waits on a clock: the lock is a file this process owns, held and released by the test, and the kept state is observed through the state file. HAND-DERIVED: the lock file is `<pid>:<token>` with this process's own pid, alive by construction (as in session_save_lock_budget.test.ts); the state file shape is the one saveSessionState writes (src/session_store.ts, `atomicWriteText(p, json)`). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearModuleCaches } from '../src/reset.js'
import { recordCurlDownload, recordFileRead } from '../src/session.js'
import { loadSessionState, saveSessionState, sessionSidecarPath } from '../src/session_store.js'

// The held lock makes saveSessionState wait out its budget; the sleep is replaced so the wait ends at once and no real time passes.
vi.mock('../src/process_util.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, sleepSync: (): void => undefined }
})

let home: string
let priorHome: string | undefined

beforeEach(() => {
  priorHome = process.env['TOKEN_GOAT_HOME']
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kept-entries-'))
  process.env['TOKEN_GOAT_HOME'] = home
  clearModuleCaches()
})

afterEach(() => {
  if (priorHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = priorHome
  clearModuleCaches()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function sessionFile(id: string): string {
  const p = sessionSidecarPath(id, '.json')
  if (p === null) throw new Error('no session path')
  return p
}

function downloadsOnDisk(id: string): string[] {
  const state = JSON.parse(fs.readFileSync(sessionFile(id), 'utf8')) as { curlDownloads: Array<[string, string]> }
  return state.curlDownloads.map(([, value]) => path.basename(value.split(String.fromCharCode(0), 1)[0] ?? '')).sort()
}

/** Record a download, then save while the lock is held, so it stays in memory only. */
function keepOneDownloadInMemory(id: string, url: string, saved: string): string {
  loadSessionState(id)
  recordCurlDownload(url, path.join(home, saved))
  fs.mkdirSync(path.dirname(sessionFile(id)), { recursive: true })
  const lock = `${sessionFile(id)}.lock`
  fs.writeFileSync(lock, `${process.pid}:1`)
  saveSessionState(id)
  expect(fs.existsSync(sessionFile(id))).toBe(false)
  return lock
}

describe('entries kept in memory behind a held session lock', () => {
  it('reach disk with the next save after a load in between', () => {
    const id = 'kept-survive'
    const lock = keepOneDownloadInMemory(id, 'http://example.invalid/kept.zip', 'kept.zip')
    fs.rmSync(lock)

    loadSessionState(id)
    recordFileRead(path.join(home, 'later.ts'))
    saveSessionState(id)

    expect(downloadsOnDisk(id)).toEqual(['kept.zip'])
  })

  it('reach disk beside what another process saved in between', () => {
    const id = 'kept-other-process'
    const lock = keepOneDownloadInMemory(id, 'http://example.invalid/kept.zip', 'kept.zip')
    fs.rmSync(lock)
    // Another process saved a different download before this one loaded again.
    fs.writeFileSync(sessionFile(id), JSON.stringify({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [['http://example.invalid/other.zip', path.join(home, 'other.zip')]] }))

    loadSessionState(id)
    recordFileRead(path.join(home, 'after.ts'))
    saveSessionState(id)

    expect(downloadsOnDisk(id)).toEqual(['kept.zip', 'other.zip'])
  })
})
