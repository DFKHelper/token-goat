import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getDb } from '../src/db.js'
import { searchSymbolsFts } from '../src/index_reader.js'
import { clearModuleCaches } from '../src/reset.js'

const tmpDirs: string[] = []

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fts-err-'))
  tmpDirs.push(dir)
  return path.join(dir, 'index.db')
}

beforeEach(() => clearModuleCaches())

afterEach(() => {
  clearModuleCaches()
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('searchSymbolsFts on a database error', () => {
  // HAND-DERIVED: a view named symbols_fts with a column of that name makes SQLite refuse MATCH with an error that is neither a missing table nor a bad expression; the real database and loader are used.
  it('rethrows an error that is not a missing table or a bad query, rather than answering with an empty list', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('src/auth.ts', 'authenticate', 'function', 1, 5, 'body', 'docs')
    db.exec('DROP TABLE symbols_fts')
    db.exec('CREATE VIEW symbols_fts AS SELECT id AS rowid, name AS symbols_fts FROM symbols')
    expect(() => searchSymbolsFts('authenticate', 10, dbPath)).toThrow()
  })

  it('still answers an empty list when the FTS table is missing', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.exec('DROP TABLE IF EXISTS symbols_fts')
    expect(searchSymbolsFts('authenticate', 10, dbPath)).toEqual([])
  })
})
