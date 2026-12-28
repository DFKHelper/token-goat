// A `file::symbol` spec typed with backslashes names the same indexed file as the one typed with forward slashes.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { findSymbolCandidates } from '../src/read_spec.js'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-spec-slash-')))
  fs.mkdirSync(path.join(dir, 'src'))
  file = path.join(dir, 'src', 'widget.ts')
  fs.writeFileSync(file, 'export function spinWidget(): number {\n  return 1\n}\n')
  indexFileSync(file, globalDbPath())
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

// The spec names `src/widget.ts` under a folder that has no such file, so only the basename fallback inside the project can find it.
const elsewhere = (spelled: string): string => path.join(os.tmpdir(), 'tg-spec-slash-absent', spelled)

describe('findSymbolCandidates with backslashes in the file spec', () => {
  it('finds the symbol through the forward-slash spelling (control)', () => {
    const r = findSymbolCandidates('src/widget.ts', elsewhere('src/widget.ts'), 'spinWidget', dir)
    expect(r.candidates.map((c) => c.name)).toEqual(['spinWidget'])
  })

  it('finds the same symbol through the backslash spelling', () => {
    const r = findSymbolCandidates('src\\widget.ts', elsewhere('src\\widget.ts'), 'spinWidget', dir)
    expect(r.candidates.map((c) => c.name)).toEqual(['spinWidget'])
  })

  it.skipIf(process.platform === 'win32')('an exact name wins first: a file whose name really holds a backslash is found by that name', () => {
    // HAND-DERIVED: the row a writer that kept the name as typed would store. The indexer cannot make it on Linux or macOS, because its key spells every separator `/` (normalizePath) and the key is what it opens, so indexing the file `a\b.ts` reads `a/b.ts`, finds nothing and writes no row; the row is seeded here to reach the as-typed spelling the lookup tries first.
    const stored = `${normalizePath(dir)}/a\\b.ts`
    getDb(globalDbPath())
      .prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(stored, 'oddOne', 'function', 1, 3, 'export function oddOne(): number {\n  return 2\n}', '')
    const r = findSymbolCandidates('a\\b.ts', elsewhere('a\\b.ts'), 'oddOne', dir)
    expect(r.candidates.map((c) => c.filePath)).toEqual([stored])
  })
})
