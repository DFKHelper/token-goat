/** A symbol or heading search that cannot read its index throws, so parallel_search names the failed channel; a query FTS rejects or a missing table stays an empty answer. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { searchSymbolsFtsByKind } from '../src/search/symbol_fts.js'

const dirs: string[] = []

afterEach(() => {
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function scratch(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fts-fail-'))
  dirs.push(d)
  return d
}

describe('searchSymbolsFtsByKind failures', () => {
  // HAND-DERIVED: a text file is not a SQLite database, so opening it fails with SQLite's "file is not a database", which is neither a missing table nor a bad MATCH expression.
  it('throws when the index file cannot be read as a database', () => {
    const dbPath = path.join(scratch(), 'broken.db')
    fs.writeFileSync(dbPath, 'this is not a sqlite database, it is just text padded out. '.repeat(100))
    expect(() => searchSymbolsFtsByKind('gizmo', 10, dbPath, undefined, { notEquals: 'heading' })).toThrow()
  })

  // HAND-DERIVED: a valid database with no symbols_fts table makes SQLite say "no such table", the benign case index_reader.ts::searchSymbolsFts already answers with an empty list.
  it('answers empty when the database has no symbols_fts table', () => {
    const dbPath = path.join(scratch(), 'empty.db')
    const db = new Database(dbPath)
    db.exec('CREATE TABLE unrelated (x INTEGER)')
    db.close()
    expect(searchSymbolsFtsByKind('gizmo', 10, dbPath, undefined, { equals: 'heading' })).toEqual([])
  })
})
