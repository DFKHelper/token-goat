// Pins readWindowFromDisk output; HAND-DERIVED: LF slicing (small files), universal streaming (large).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readWindowFromDisk } from '../src/hooks_read_slice.js'
import { normalizePath } from '../src/paths.js'
import { makeHookEvent } from './helpers/hook-event.js'

const SMALL_CASES = [
  { name: 'empty file, first line', content: '', offset: 1, limit: 1, expected: '' },
  { name: 'empty file, line past the end', content: '', offset: 2, limit: 1, expected: '' },
  { name: 'single empty line, first line', content: '\n', offset: 1, limit: 1, expected: '' },
  { name: 'single empty line, empty last piece', content: '\n', offset: 2, limit: 1, expected: '' },
  { name: 'single empty line, both pieces', content: '\n', offset: 1, limit: 2, expected: '\n' },
  { name: 'LF, first line', content: 'abc\ndef\n', offset: 1, limit: 1, expected: 'abc' },
  { name: 'LF, second line', content: 'abc\ndef\n', offset: 2, limit: 1, expected: 'def' },
  { name: 'LF, empty last piece', content: 'abc\ndef\n', offset: 3, limit: 1, expected: '' },
  { name: 'LF, no final newline, second line', content: 'abc\ndef', offset: 2, limit: 1, expected: 'def' },
  { name: 'LF, one line, past the last piece', content: 'abc\n', offset: 3, limit: 1, expected: '' },
  { name: 'CRLF, first line keeps its CR', content: 'abc\r\n', offset: 1, limit: 1, expected: 'abc\r' },
  { name: 'lone CR is line content', content: 'abc\rdef', offset: 1, limit: 1, expected: 'abc\rdef' },
]

// 2700 filler lines of 100 bytes put the file past STREAMING_READ_MIN_BYTES (256 KB), so windows stream.
const LARGE_CONTENT = ('x'.repeat(99) + '\n').repeat(2700) + 'abc\r\ndef\rghi'

const LARGE_CASES = [
  { name: 'streamed CRLF line drops its CR', offset: 2701, limit: 1, expected: 'abc' },
  { name: 'streamed lone CR ends a line', offset: 2702, limit: 1, expected: 'def' },
  { name: 'streamed last line without final newline', offset: 2703, limit: 1, expected: 'ghi' },
  { name: 'streamed window past the end', offset: 2704, limit: 1, expected: '' },
]

describe('readWindowFromDisk slice output is unchanged by the lineWindowBytes fix', () => {
  let dir: string
  let seq = 0

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'tg-slice-pins-'))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function sliceOf(content: string, offset: number, limit: number): string | null {
    const file = path.join(dir, `slice-${seq++}.txt`)
    writeFileSync(file, content, 'utf8')
    return readWindowFromDisk(makeHookEvent({ toolInput: { file_path: file, offset, limit } }), normalizePath(file))
  }

  it.each(SMALL_CASES)('small file: $name', ({ content, offset, limit, expected }) => {
    expect(sliceOf(content, offset, limit)).toBe(expected)
  })

  it.each(LARGE_CASES)('$name', ({ offset, limit, expected }) => {
    expect(sliceOf(LARGE_CONTENT, offset, limit)).toBe(expected)
  })
})
