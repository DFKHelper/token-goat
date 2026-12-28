import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearModuleCaches } from '../src/reset.js'
import {
  bookFileRead,
  clearFileTruncated,
  clearWholeReadFolded,
  confirmFileReadDelivered,
  epochReadCounts,
  exportSessionState,
  getSessionFileEntry,
  importSessionState,
  recordFileRead,
  unrecordFailedRead,
  wasFileFullyReadThisSession,
  type SerializedSession,
} from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { normalizePath } from '../src/paths.js'

// HAND-DERIVED: each row counts reads by hand from the order of the hook events two processes (or three declined reads) produce; the Claude Code rows carry a tool_use_id on every event, as the host sends one.
let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-merge-open-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  clearModuleCaches()
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function empty(): SerializedSession {
  return { files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
}

function makeFile(name: string): string {
  const p = path.join(tmpHome, name)
  fs.writeFileSync(p, 'data')
  return p
}

describe('reads the host never delivered are not counted (N20 finding 1)', () => {
  it('Claude Code: three declined whole reads in a row leave nothing counted', () => {
    const p = makeFile('declined.env')
    bookFileRead(p, true, 'toolu_1')
    bookFileRead(p, true, 'toolu_2')
    bookFileRead(p, true, 'toolu_3')
    expect(wasFileFullyReadThisSession(p)).toBe(false)
    const counts = epochReadCounts(getSessionFileEntry(p)!)
    expect(counts.reads).toBe(0)
    expect(counts.fullReads).toBe(0)
  })
})

describe('two parallel reads saved by two processes keep both bookings (N20 finding 3)', () => {
  for (const failing of ['A', 'B'] as const) {
    it(`Claude Code: ${failing} fails, the other is delivered, one read is counted`, () => {
      const p = makeFile('parallel.ts')
      importSessionState(empty())
      bookFileRead(p, true, 'A')
      saveSessionState('sid-par')
      clearModuleCaches()
      importSessionState(empty())
      bookFileRead(p, true, 'B')
      saveSessionState('sid-par')

      clearModuleCaches()
      loadSessionState('sid-par')
      const delivered = failing === 'A' ? 'B' : 'A'
      unrecordFailedRead(p, failing)
      confirmFileReadDelivered(p, delivered)
      expect(getSessionFileEntry(p)?.readCount).toBe(1)
      expect(getSessionFileEntry(p)?.fullReadCount).toBe(1)
    })
  }

  it('Claude Code: both fail, nothing is counted', () => {
    const p = makeFile('parallel-both.ts')
    importSessionState(empty())
    bookFileRead(p, true, 'A')
    saveSessionState('sid-par2')
    clearModuleCaches()
    importSessionState(empty())
    bookFileRead(p, true, 'B')
    saveSessionState('sid-par2')

    clearModuleCaches()
    loadSessionState('sid-par2')
    unrecordFailedRead(p, 'A')
    unrecordFailedRead(p, 'B')
    expect(getSessionFileEntry(p)?.readCount).toBe(0)
    expect(wasFileFullyReadThisSession(p)).toBe(false)
  })
})

describe('an explicit clear of the folded and cut marks survives the save (N20 finding 6)', () => {
  function seedMarked(p: string, mark: 'wholeReadFolded' | 'wasTruncated'): void {
    const normalized = normalizePath(p)
    importSessionState({ ...empty(), files: [{ path: normalized, readCount: 1, lastReadAt: 100, wasEdited: false, sizeBytes: 4, lastFullReadAt: 100, fullReadCount: 1, [mark]: true }] })
    saveSessionState('sid-mark')
  }

  it('a later unfolded whole Read clears the folded mark', () => {
    const p = makeFile('folded.ts')
    seedMarked(p, 'wholeReadFolded')
    clearModuleCaches()
    loadSessionState('sid-mark')
    expect(getSessionFileEntry(p)?.wholeReadFolded).toBe(true)
    clearWholeReadFolded(p)
    saveSessionState('sid-mark')
    clearModuleCaches()
    loadSessionState('sid-mark')
    expect(getSessionFileEntry(p)?.wholeReadFolded).not.toBe(true)
  })

  it('a later whole Read delivered in full clears the cut mark', () => {
    const p = makeFile('cut.ts')
    seedMarked(p, 'wasTruncated')
    clearModuleCaches()
    loadSessionState('sid-mark')
    expect(getSessionFileEntry(p)?.wasTruncated).toBe(true)
    clearFileTruncated(p)
    saveSessionState('sid-mark')
    clearModuleCaches()
    loadSessionState('sid-mark')
    expect(getSessionFileEntry(p)?.wasTruncated).not.toBe(true)
  })

  it('a mark nobody cleared stays set after another process saves', () => {
    const p = makeFile('kept.ts')
    seedMarked(p, 'wholeReadFolded')
    clearModuleCaches()
    loadSessionState('sid-mark')
    recordFileRead(p, false)
    saveSessionState('sid-mark')
    clearModuleCaches()
    loadSessionState('sid-mark')
    expect(getSessionFileEntry(p)?.wholeReadFolded).toBe(true)
    expect(exportSessionState().files).toHaveLength(1)
  })
})
