// HAND-DERIVED from 088a13822:src/hooks_read.ts:186-193 (pre-branch): LF split, bytes+1 per piece.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lineWindowBytes } from '../src/hooks_read.js'

const CASES = [
  { name: 'empty file, first line', content: '', offset: 1, limit: 1, expected: 1 },
  { name: 'empty file, two lines', content: '', offset: 1, limit: 2, expected: 1 },
  { name: 'empty file, line past the end', content: '', offset: 2, limit: 1, expected: 0 },
  { name: 'single empty line, first line', content: '\n', offset: 1, limit: 1, expected: 1 },
  { name: 'single empty line, empty last piece', content: '\n', offset: 2, limit: 1, expected: 1 },
  { name: 'single empty line, both pieces', content: '\n', offset: 1, limit: 2, expected: 2 },
  { name: 'single empty line, past the end', content: '\n', offset: 3, limit: 1, expected: 0 },
  // BOM rows: HAND-DERIVED from 088a13822:src/hooks_read.ts:186-193 (readFileSync keeps U+FEFF).
  { name: 'UTF-8 BOM, first line', content: '\uFEFFa\nb', offset: 1, limit: 1, expected: 5 },
  { name: 'UTF-8 BOM, second line', content: '\uFEFFa\nb', offset: 2, limit: 1, expected: 2 },
  { name: 'UTF-8 BOM, empty first line', content: '\uFEFF\nb', offset: 1, limit: 1, expected: 4 },
  { name: 'UTF-8 BOM, single line with no newline (end-of-file return)', content: '\uFEFFa', offset: 1, limit: 1, expected: 5 },
  { name: 'LF, first line', content: 'abc\ndef\n', offset: 1, limit: 1, expected: 4 },
  { name: 'LF, second line', content: 'abc\ndef\n', offset: 2, limit: 1, expected: 4 },
  { name: 'LF, one line, empty last piece', content: 'abc\n', offset: 2, limit: 1, expected: 1 },
  { name: 'LF, empty last piece after two lines', content: 'abc\ndef\n', offset: 3, limit: 1, expected: 1 },
  { name: 'LF, past the last piece', content: 'abc\ndef\n', offset: 4, limit: 1, expected: 0 },
  { name: 'LF, lines 2 and 3', content: 'abc\ndef\n', offset: 2, limit: 2, expected: 5 },
  { name: 'LF, all three pieces', content: 'abc\ndef\n', offset: 1, limit: 3, expected: 9 },
  { name: 'LF, last line without final newline', content: 'abc\nxy', offset: 2, limit: 1, expected: 3 },
  { name: 'no final newline, second line', content: 'abc\ndef', offset: 2, limit: 1, expected: 4 },
  { name: 'no final newline, window past the end', content: 'abc\ndef', offset: 2, limit: 5, expected: 4 },
  { name: 'CRLF, first line', content: 'abc\r\n', offset: 1, limit: 1, expected: 5 },
  { name: 'CRLF, empty last piece', content: 'abc\r\n', offset: 2, limit: 1, expected: 1 },
  { name: 'CRLF, second line', content: 'abc\r\ndef\r\n', offset: 2, limit: 1, expected: 5 },
  { name: 'CRLF, both lines', content: 'abc\r\ndef\r\n', offset: 1, limit: 2, expected: 10 },
  { name: 'lone CR is line content, one piece', content: 'abc\rdef', offset: 1, limit: 1, expected: 8 },
  { name: 'lone CR is line content, past the one piece', content: 'abc\rdef', offset: 2, limit: 1, expected: 0 },
  { name: 'lone CR at end of file', content: 'abc\r', offset: 1, limit: 1, expected: 5 },
]

describe('lineWindowBytes prices a line window as the pre-branch LF split did', () => {
  let dir: string
  let seq = 0

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tg-line-window-bytes-'))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(CASES)('$name', ({ content, offset, limit, expected }) => {
    const file = path.join(dir, `case-${seq++}.txt`)
    writeFileSync(file, content, 'utf8')
    expect(lineWindowBytes(file, offset, limit)).toBe(expected)
  })
})
