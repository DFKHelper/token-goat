/** A `.db` or `.db3` file whose head is UTF-16 LE text with its byte order mark is text, so the file-type handler lets it through instead of sending it to the sqlite commands, which fail on it. A real SQLite header, an unmarked file with NUL bytes and a mark with no text stay with the sqlite answer. Provenance: FORMAT-DERIVED from src/encoding.ts::detectSourceEncoding (the UTF-16 LE mark is FF FE), and from a Read of a UTF-16 LE, a UTF-16 BE and a UTF-32 LE file in a Claude Code session, which showed only the first as text. The SQLite magic string is the 16-byte header the file format documents at https://www.sqlite.org/fileformat.html. */
import { describe, expect, it } from 'vitest'

import { dispatchFileTypeHandler } from '../src/hints/file_type_handler.js'

const utf16le = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
const utf16be = (text: string): Buffer => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])
const SQLITE_HEAD = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(84)])

describe('a .db or .db3 file whose head is marked UTF-16 LE text', () => {
  for (const ext of ['db', 'db3']) {
    it(`lets a .${ext} file through that is really UTF-16 LE text`, () => {
      const result = dispatchFileTypeHandler(`/path/to/notes.${ext}`, '', undefined, {}, utf16le('plain notes, not a database\r\n'))
      expect(result?.shouldBlock).toBe(false)
    })

    it(`keeps the sqlite answer for a real SQLite .${ext} file`, () => {
      const result = dispatchFileTypeHandler(`/path/to/real.${ext}`, '', undefined, {}, SQLITE_HEAD)
      expect(result?.shouldBlock).toBe(true)
      expect(result?.message).toContain('sqlite-tables')
    })

    it(`keeps the sqlite answer for an unmarked .${ext} file with NUL bytes`, () => {
      const result = dispatchFileTypeHandler(`/path/to/odd.${ext}`, '', undefined, {}, Buffer.from('p\0l\0a\0i\0n\0 \0t\0e\0x\0t\0', 'latin1'))
      expect(result?.shouldBlock).toBe(true)
      expect(result?.message).toContain('sqlite-tables')
    })
  }

  it('keeps the sqlite answer for UTF-16 BE text, which Claude Code does not show as text', () => {
    const result = dispatchFileTypeHandler('/path/to/notes.db', '', undefined, {}, utf16be('plain notes\r\n'))
    expect(result?.shouldBlock).toBe(true)
    expect(result?.message).toContain('sqlite-tables')
  })

  it('keeps the sqlite answer for UTF-32 LE text, which Claude Code does not show as text', () => {
    const utf32le = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), ...Array.from('plain', (ch) => Buffer.from([ch.charCodeAt(0), 0, 0, 0]))])
    const result = dispatchFileTypeHandler('/path/to/notes.db', '', undefined, {}, utf32le)
    expect(result?.shouldBlock).toBe(true)
    expect(result?.message).toContain('sqlite-tables')
  })

  it('keeps the sqlite answer when no bytes could be read', () => {
    expect(dispatchFileTypeHandler('/path/to/gone.db', '', undefined, {}, undefined)?.shouldBlock).toBe(true)
    expect(dispatchFileTypeHandler('/path/to/gone.db', '', undefined, {}, Buffer.alloc(0))?.shouldBlock).toBe(true)
  })
})
