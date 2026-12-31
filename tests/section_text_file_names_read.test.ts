/** Section on a text, Markdown or rst file with no headings names a read of its lines. HAND-DERIVED: ranges counted from the test's files. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { runSection } from '../src/read_section.js'

const LONG_TEXT = Array.from({ length: 120 }, (_, i) => `line ${i + 1} of prose`).join('\n') + '\n'
const SHORT_RST = 'First paragraph of notes.\nSecond paragraph of notes.\n'

let dir: string

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-section-text-read-')))
  fs.writeFileSync(path.join(dir, 'long.txt'), LONG_TEXT)
  fs.writeFileSync(path.join(dir, 'notes.md'), 'a plain paragraph\nand another\n')
  fs.writeFileSync(path.join(dir, 'short.rst'), SHORT_RST)
  fs.writeFileSync(path.join(dir, 'data.json'), '{\n  "a": 1\n}\n')
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('section on a text file with no headings', () => {
  it('names a read of the first 80 lines of a long text file', () => {
    const r = runSection({ spec: 'long.txt::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).toContain('has no headings')
    expect(r.text).toContain('token-goat read "long.txt" "1-80"')
  })

  it('names a read ending at the real last line of a Markdown file shorter than 80 lines', () => {
    const r = runSection({ spec: 'notes.md::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).toContain('has no headings')
    expect(r.text).toContain('token-goat read "notes.md" "1-2"')
  })

  it('names a read ending at the real last line of an rst file shorter than 80 lines', () => {
    const r = runSection({ spec: 'short.rst::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).toContain('token-goat read "short.rst" "1-2"')
  })

  it('keeps the present text for a data file, with no read line added', () => {
    const r = runSection({ spec: 'data.json::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('token-goat read')
  })

  it('a file that does not exist keeps its own message and names no read command', () => {
    const r = runSection({ spec: 'missing.md::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('token-goat read')
  })
})
