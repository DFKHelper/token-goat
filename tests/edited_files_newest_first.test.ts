/** The edited-files lists shown to the model after a compaction, and the 500-entry cap on saved session state, must keep the newest edits. Provenance: HAND-DERIVED. Entries are written with the producer's own shape (recordFileEdit stores lastReadAt 0 and a lastEditedAt stamp), the expected order is computed from the stamps given here, independent of the code. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildManifest } from '../src/manifest.js'
import { exportSessionState, importSessionState, type FileEntry, type SerializedSession } from '../src/session.js'
import { saveSessionState } from '../src/session_store.js'

const EMPTY_STATE = JSON.parse(JSON.stringify(exportSessionState()))

let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-newest-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  } catch {
    // best-effort
  }
})

/** A file this session edited and never read, as recordFileEdit stores it. */
function editedOnly(i: number): FileEntry {
  return { path: `/proj/edit-${String(i).padStart(3, '0')}.ts`, readCount: 0, lastReadAt: 0, wasEdited: true, lastEditedAt: 1_000_000 + i, sizeBytes: 10 }
}

function sessionWith(files: FileEntry[]): SerializedSession {
  return { files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
}

describe('newest edits survive', () => {
  it('manifest lists the newest edited files first when more than the row cap were edited', () => {
    // Stored oldest-first, the order recordFileEdit appends in.
    importSessionState(sessionWith(Array.from({ length: 50 }, (_, i) => editedOnly(i))))
    const text = buildManifest('sid-manifest-order')
    expect(text).toContain('edit-049.ts')
    expect(text).not.toContain('edit-000.ts')
    expect(text.indexOf('edit-049.ts')).toBeLessThan(text.indexOf('edit-048.ts'))
  })

  it('the 500-entry cap keeps edited files that were never read, newest first', () => {
    importSessionState(sessionWith(Array.from({ length: 510 }, (_, i) => editedOnly(i))))
    saveSessionState('sid-cap-newest')
    const saved = JSON.parse(fs.readFileSync(path.join(tmpHome, 'sessions', 'sid-cap-newest.json'), 'utf8')) as SerializedSession
    const paths = new Set(saved.files.map((f) => f.path))
    expect(saved.files).toHaveLength(500)
    expect(paths.has('/proj/edit-509.ts')).toBe(true)
    expect(paths.has('/proj/edit-010.ts')).toBe(true)
    expect(paths.has('/proj/edit-000.ts')).toBe(false)
    expect(paths.has('/proj/edit-009.ts')).toBe(false)
  })
})
