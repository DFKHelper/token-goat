/** `getSqliteSchema`, `getSqliteTables` and `formatSqliteSchema` against a view SQLite cannot describe, generated columns and a foreign key declared without a column. Provenance: every fixture here is HAND-DERIVED from the SQL text in this file (a view over a dropped table, `GENERATED ALWAYS AS`, `REFERENCES notes` with no column list) and the expected strings are computed from that DDL, not from the formatter; the `no such table` text is CAPTURE (thrown by PRAGMA table_xinfo on such a view in the installed SQLite). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { formatSqliteSchema, getSqliteSchema, getSqliteTables } from '../src/sqlite_query.js'
import Database from '../src/sqlite_driver.js'

let dir: string
let dbPath: string
let textPath: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sqlite-views-'))
  dbPath = path.join(dir, 'fixture.db')
  textPath = path.join(dir, 'plain.txt')
  fs.writeFileSync(textPath, 'this is not a database, only text that is long enough to fill a header')
  const db = new Database(dbPath)
  try {
    db.exec('CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)')
    db.exec('CREATE TABLE gone(id INTEGER)')
    db.exec('CREATE VIEW broken_view AS SELECT id FROM gone')
    db.exec('CREATE VIEW good_view AS SELECT id, body FROM notes')
    db.exec('DROP TABLE gone')
    db.exec('CREATE TABLE gen(a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) STORED, c INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL)')
    db.exec('CREATE TABLE child(id INTEGER PRIMARY KEY, note_id INTEGER REFERENCES notes)')
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(title, body)')
  } finally {
    db.close()
  }
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a view SQLite cannot describe does not hide the other objects', () => {
  it('keeps the broken view with its CREATE text and the error, and lists the rest', () => {
    const result = getSqliteSchema(dbPath)
    const names = result.tables.map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['notes', 'good_view', 'broken_view', 'gen', 'child']))
    const broken = result.tables.find((t) => t.name === 'broken_view')
    expect(broken?.kind).toBe('view')
    expect(broken?.createSql).toBe('CREATE VIEW broken_view AS SELECT id FROM gone')
    expect(broken?.error).toContain('no such table')
    expect(broken?.columns).toEqual([])
    expect(result.tables.find((t) => t.name === 'good_view')?.columns.map((c) => c.name)).toEqual(['id', 'body'])
  })

  it('prints the broken view with its CREATE text and error through display-safe text', () => {
    const out = formatSqliteSchema(getSqliteSchema(dbPath))
    expect(out).toContain('broken_view  (view)')
    expect(out).toContain('CREATE VIEW broken_view AS SELECT id FROM gone')
    expect(out).toMatch(/error: .*no such table/)
    expect(out).toContain('notes  (table, 0 rows)')
  })

  it('shows an error carrying a control character without the raw character', () => {
    const out = formatSqliteSchema({
      tables: [{ name: 'v', kind: 'view', createSql: 'CREATE VIEW v AS SELECT 1', error: 'no such table: a\u001b[31mb', columns: [], indexes: [], foreignKeys: [], rowCount: null }],
    })
    expect(out).not.toContain('\u001b')
  })

  it('still fails for a file that is not a database', () => {
    expect(() => getSqliteSchema(textPath)).toThrow(/not a valid SQLite database/)
  })
})

describe('generated columns are listed and hidden virtual-table columns are not', () => {
  it('lists a stored and a virtual generated column in the schema', () => {
    const gen = getSqliteSchema(dbPath).tables.find((t) => t.name === 'gen')
    expect(gen?.columns.map((c) => c.name)).toEqual(['a', 'b', 'c'])
  })

  it('counts them in the table inventory', () => {
    const gen = getSqliteTables(dbPath).find((t) => t.name === 'gen')
    expect(gen?.columnCount).toBe(3)
  })

  it('leaves out the hidden columns of an fts5 table', () => {
    const docs = getSqliteSchema(dbPath).tables.find((t) => t.name === 'docs')
    expect(docs?.columns.map((c) => c.name)).toEqual(['title', 'body'])
    expect(getSqliteTables(dbPath).find((t) => t.name === 'docs')?.columnCount).toBe(2)
  })
})

describe('a foreign key declared without a column', () => {
  it('prints the table alone, not table.null', () => {
    const out = formatSqliteSchema(getSqliteSchema(dbPath))
    expect(out).toContain('note_id -> notes')
    expect(out).not.toContain('notes.null')
    expect(out).not.toContain('.null')
  })

  it('keeps table.column when the column is named', () => {
    const out = formatSqliteSchema({
      tables: [{ name: 't', kind: 'table', columns: [], indexes: [], foreignKeys: [{ table: 'notes', from: 'n', to: 'id' }], rowCount: 0 }],
    })
    expect(out).toContain('n -> notes.id')
  })
})
