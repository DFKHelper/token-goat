/** A .db or .db3 file whose first bytes are neither the SQLite header nor binary is read as text; a real database and an unreadable file keep the database answer. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { dispatchFileTypeHandler } from '../src/hints/file_type_handler.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function put(name: string, bytes: Buffer): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sqlite-ext-'))
  dirs.push(d)
  const p = path.join(d, name)
  fs.writeFileSync(p, bytes)
  return p
}

// FORMAT-DERIVED: the SQLite file format header is the 16 bytes "SQLite format 3" plus a NUL (https://www.sqlite.org/fileformat2.html#the_database_header); the text body is typed here.
const HEADER = Buffer.concat([Buffer.from('SQLite format 3', 'latin1'), Buffer.from([0]), Buffer.alloc(84)])
const TEXT = Buffer.from('key=value\n'.repeat(10))

// The caller (the Read hook) hands over the first bytes it read; a file it could not read gives none.
const run = (p: string) => dispatchFileTypeHandler(p, '', 0, {}, fs.existsSync(p) ? fs.readFileSync(p).subarray(0, 16) : undefined)

describe('dispatchFileTypeHandler on .db and .db3', () => {
  it.each(['notes.db', 'notes.db3'])('does not call text content a database: %s', (name) => {
    expect(run(put(name, TEXT))?.shouldBlock).toBe(false)
  })

  it('keeps the database answer for the real header and for a NUL in the first 16 bytes', () => {
    for (const bytes of [HEADER, Buffer.from('abc\0def', 'latin1')]) {
      const result = run(put('real.db', bytes))
      expect(result?.shouldBlock).toBe(true)
      expect(result?.message).toContain('SQLite database')
    }
  })

  it('keeps the database answer for a file that cannot be read and for an empty one', () => {
    expect(run(path.join(os.tmpdir(), 'tg-sqlite-ext-missing', 'gone.db'))?.message).toContain('SQLite database')
    expect(run(put('empty.db', Buffer.alloc(0)))?.message).toContain('SQLite database')
  })

  it('still treats a .sqlite file as a database whatever its bytes', () => {
    expect(run(put('a.sqlite', TEXT))?.message).toContain('SQLite database')
  })
})
