// Fixture provenance: HAND-DERIVED. The marks are the ones the session ledger itself books for a whole read of a file (recordFileRead, markFileTruncated, recordFileLineRange, recordFileServedOutput); forgetFileReads is what the refused-Edit failure hook calls (tests/edit_refusal_allows_read.test.ts).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearModuleCaches } from '../src/reset.js'
import {
  exportSessionState,
  forgetFileReads,
  getFileLineRanges,
  getFileServedOutputs,
  getSessionFiles,
  importSessionState,
  markFileTruncated,
  recordFileLineRange,
  recordFileRead,
  recordFileServedOutput,
  type FileEntry,
} from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { normalizePath } from '../src/paths.js'

let dir = ''
let file = ''
let sid = ''
let seq = 0

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-forget-merge-'))
  file = normalizePath(path.join(dir, 'GUIDE.md'))
  fs.writeFileSync(file, 'line\n'.repeat(200))
  seq += 1
  sid = `s-forget-merge-${process.pid}-${seq}-${Math.random().toString(36).slice(2)}`
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  fs.rmSync(dir, { recursive: true, force: true })
})

function entryOf(): FileEntry | undefined {
  return [...getSessionFiles().values()].find((e) => normalizePath(e.path).toLowerCase() === file.toLowerCase())
}

/** What a hook process holds after a whole Read was delivered truncated and a command showed lines 1-40. */
function bookTheFile(): void {
  recordFileRead(file, true)
  markFileTruncated(file, true)
  recordFileLineRange(file, 1, 40)
  recordFileServedOutput(file, 'out-1')
}

function expectForgotten(where: string): void {
  const entry = entryOf()
  expect(entry?.lastFullReadAt, `${where}: lastFullReadAt`).toBeUndefined()
  expect(entry?.wasTruncated, `${where}: wasTruncated`).toBeUndefined()
  expect(entry?.readCount ?? 0, `${where}: readCount`).toBe(0)
  expect(getFileLineRanges(file), `${where}: booked ranges`).toEqual([])
  expect(getFileServedOutputs(file), `${where}: served outputs`).toEqual([])
}

describe('forgetFileReads against the saved copies of the session state', () => {
  it('the hook that forgets, saving over a disk copy that still holds the marks, leaves them forgotten', () => {
    loadSessionState(sid)
    bookTheFile()
    saveSessionState(sid)
    expect(entryOf()?.lastFullReadAt).toBeDefined()

    clearModuleCaches()
    loadSessionState(sid)
    expect(entryOf()?.wasTruncated).toBe(true)
    forgetFileReads(file)
    saveSessionState(sid)
    expectForgotten('in memory after the save')

    clearModuleCaches()
    loadSessionState(sid)
    expectForgotten('after a fresh load of the saved copy')
  })

  it('an older copy of the state saved after the forget does not bring the marks back', () => {
    loadSessionState(sid)
    bookTheFile()
    saveSessionState(sid)
    const older = exportSessionState()

    clearModuleCaches()
    loadSessionState(sid)
    forgetFileReads(file)
    saveSessionState(sid)

    clearModuleCaches()
    loadSessionState(sid)
    importSessionState(older)
    saveSessionState(sid)

    clearModuleCaches()
    loadSessionState(sid)
    expectForgotten('after the older copy was saved over the forgotten one')
  })
})
