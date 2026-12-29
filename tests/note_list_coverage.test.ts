/** `note-list` says how many notes it could not check, and does not call a note stale (or fresh) on rows that say nothing about its file. Drives runNoteList against a real index in the isolated data dir. Fixtures are HAND-DERIVED: each source file is written here and indexed by the real pipeline (indexFileSync); the cap of 25 files is STALE_CHECK_FILE_CAP read from src/read_commands.ts, and the removed rows stand for a damaged index. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { getDisplayRoot } from '../src/project.js'
import { quotedArg } from '../src/hint_suggestion_guard.js'
import { computeFileFingerprint, computeSymbolFingerprint, upsertNote, WHOLE_FILE_NOTE_SYMBOL } from '../src/notes.js'
import { indexFileSync } from '../src/parser.js'
import { runNoteList } from '../src/read_inspect.js'
import { STALE_CHECK_FILE_CAP } from '../src/read_commands.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function capture(fn: () => { text: string; code: number }): { text: string; stderr: string } {
  let stderr = ''
  const errW = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { text: fn().text, stderr }
  } finally {
    process.stderr.write = errW
  }
}

const SOURCE = 'export function noted(): number {\n  return 1\n}\n'
const EDITED = SOURCE + 'export function added(): number {\n  return 2\n}\n'

function put(name: string, text: string): string {
  const full = path.join(root, name)
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
  return full
}

/** One whole-file note on each of `count` files, the last file then edited behind the index. */
function notesOnFiles(count: number): void {
  for (let i = 0; i < count; i++) {
    const f = put(`f${String(i).padStart(2, '0')}.ts`, SOURCE)
    upsertNote(f, WHOLE_FILE_NOTE_SYMBOL, 'remember this', computeFileFingerprint(f))
  }
  fs.writeFileSync(path.join(root, `f${String(count - 1).padStart(2, '0')}.ts`), EDITED)
}

function wipeSymbolRows(): void {
  getDb(globalDbPath()).prepare('DELETE FROM symbols').run()
}

function wipeAllRows(): void {
  const db = getDb(globalDbPath())
  db.prepare('DELETE FROM symbols').run()
  db.prepare('DELETE FROM files').run()
}

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-note-list-cov-')))
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  const db = getDb(globalDbPath())
  db.prepare('DELETE FROM notes').run()
  db.prepare('DELETE FROM symbols').run()
  db.prepare('DELETE FROM files').run()
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

describe('note-list names the notes it did not check', () => {
  it('past the file cap, says how many notes were not checked and the command that checks them, never "none stale"', () => {
    notesOnFiles(STALE_CHECK_FILE_CAP + 1)
    const r = capture(() => runNoteList({ staleOnly: true }))
    expect(r.text).not.toContain('none stale')
    expect(r.text).toContain('1 note was not checked')
    expect(r.text).toContain(`token-goat index ${quotedArg(getDisplayRoot() ?? root)}`)
  })

  it('at exactly the cap checks everything and adds no line', () => {
    notesOnFiles(STALE_CHECK_FILE_CAP)
    const r = capture(() => runNoteList({ staleOnly: true }))
    expect(r.text).not.toContain('not checked')
    expect(r.text).toContain('[STALE]')
  })

  it('keeps the JSON shape and puts the same line on stderr', () => {
    notesOnFiles(STALE_CHECK_FILE_CAP + 1)
    const r = capture(() => runNoteList({ json: true }))
    const items = JSON.parse(r.text) as { filePath: string; stale: boolean }[]
    expect(items).toHaveLength(STALE_CHECK_FILE_CAP + 1)
    expect(Object.keys(items[0] as object).sort()).toEqual(['filePath', 'stale', 'symbol', 'updatedAt'])
    expect(r.stderr).toContain('1 note was not checked')
  })
})

describe('note-list on a file the index says nothing about', () => {
  it('indexes a file with no rows first, so an unchanged file is not stale', () => {
    const f = put('a.ts', SOURCE)
    upsertNote(f, 'noted', 'remember this', computeSymbolFingerprint(f, 'noted')!)
    wipeAllRows()
    expect(capture(() => runNoteList({})).text).not.toContain('[STALE]')
  })

  it('keeps a file gone from disk, with no rows left, stale', () => {
    const f = put('a.ts', SOURCE)
    upsertNote(f, 'noted', 'remember this', computeSymbolFingerprint(f, 'noted')!)
    wipeAllRows()
    fs.rmSync(f)
    expect(capture(() => runNoteList({})).text).toContain('[STALE]')
  })

  it('keeps a symbol removed from a file that still has rows stale', () => {
    const f = put('a.ts', SOURCE + 'export function other(): number {\n  return 3\n}\n')
    upsertNote(f, 'noted', 'remember this', computeSymbolFingerprint(f, 'noted')!)
    fs.writeFileSync(f, 'export function other(): number {\n  return 3\n}\n')
    expect(capture(() => runNoteList({})).text).toContain('[STALE]')
  })

  it('says unknown, not stale, for a symbol note whose symbol rows are gone while the file row remains', () => {
    const f = put('a.ts', SOURCE)
    upsertNote(f, 'noted', 'remember this', computeSymbolFingerprint(f, 'noted')!)
    wipeSymbolRows()
    expect(capture(() => runNoteList({})).text).not.toContain('[STALE]')
  })

  it('says unknown, not stale, for a whole-file note whose symbol rows are gone while the file row remains', () => {
    const f = put('a.ts', SOURCE)
    upsertNote(f, WHOLE_FILE_NOTE_SYMBOL, 'remember this', computeFileFingerprint(f))
    wipeSymbolRows()
    expect(capture(() => runNoteList({})).text).not.toContain('[STALE]')
  })
})
