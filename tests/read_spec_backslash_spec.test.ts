// A `file::symbol` spec typed with backslashes names the same indexed file as the one typed with forward slashes.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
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
    const odd = path.join(dir, 'a\\b.ts')
    fs.writeFileSync(odd, 'export function oddOne(): number {\n  return 2\n}\n')
    indexFileSync(odd, globalDbPath())
    const r = findSymbolCandidates('a\\b.ts', odd, 'oddOne', dir)
    expect(r.candidates.map((c) => c.filePath)).toEqual([odd])
  })
})
