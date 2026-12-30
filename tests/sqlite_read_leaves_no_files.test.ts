/** A plain `sqlite-query` / `sqlite-schema` read must leave no `-shm` or `-wal` beside the database, and must still see rows that only a live `-wal` holds. Provenance: HAND-DERIVED. The rows are inserted by this file; the claim that a read-only open of a closed WAL database creates `-shm`/`-wal` was observed on the pre-fix code by the first run of these tests (CAPTURE: the listing assertion failed with the extra names). The hot-journal fixture is built by copying a database and its `-journal` while a writer's transaction has spilled pages to the main file, the state a crash leaves. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import Database from '../src/sqlite_driver.js'
import type { SqliteDatabase } from '../src/sqlite_driver.js'
import { getSqliteTables, openReadonlySqlite } from '../src/sqlite_query.js'

let root: string
const open: Database[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sqlite-noside-'))
})

afterEach(() => {
  for (const db of open.splice(0)) {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
  try {
    fs.chmodSync(root, 0o755)
  } catch {
    // best effort: the folder is removed below either way
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function closedWalDb(dir: string, name = 'w.db'): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
  db.exec("INSERT INTO t(v) VALUES ('one'), ('two')")
  db.close()
  return file
}

function names(dir: string): string[] {
  return fs.readdirSync(dir).sort()
}

function rowCountViaOpen(file: string): number {
  const db = openReadonlySqlite(file)
  try {
    return (db.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number }).c
  } finally {
    db.close()
  }
}

describe('a read leaves no files beside the database', () => {
  it('reads a closed WAL database and creates no -shm or -wal', () => {
    const file = closedWalDb(path.join(root, 'plain'))
    const before = names(path.dirname(file))
    expect(before).toEqual(['w.db'])
    expect(rowCountViaOpen(file)).toBe(2)
    expect(getSqliteTables(file).map((t) => t.rowCount)).toEqual([2])
    expect(names(path.dirname(file))).toEqual(before)
  })

  it('reads a closed WAL database in a folder whose name holds a space, #, % and ?', () => {
    const odd = process.platform === 'win32' ? 'a b#c%d' : 'a b#c%d?e'
    const file = closedWalDb(path.join(root, odd))
    expect(rowCountViaOpen(file)).toBe(2)
    expect(names(path.dirname(file))).toEqual(['w.db'])
  })

  it('reads a closed WAL database on a read-only folder', (ctx) => {
    const file = closedWalDb(path.join(root, 'ro'))
    const dir = path.dirname(file)
    fs.chmodSync(dir, 0o555)
    try {
      try {
        fs.writeFileSync(path.join(dir, 'probe'), 'x')
        fs.rmSync(path.join(dir, 'probe'))
        return ctx.skip()
      } catch {
        // the folder really refuses new files here
      }
      expect(rowCountViaOpen(file)).toBe(2)
      expect(names(dir)).toEqual(['w.db'])
    } finally {
      // The folder gets its write permission back so the run can delete w.db.
      fs.chmodSync(dir, 0o755)
    }
  })

  it('reads the committed rows a live -wal still holds, and keeps the files that were there', () => {
    const dir = path.join(root, 'live')
    fs.mkdirSync(dir)
    const file = path.join(dir, 'w.db')
    const writer = new Database(file)
    open.push(writer)
    writer.pragma('journal_mode = WAL')
    writer.pragma('wal_autocheckpoint = 0')
    writer.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
    writer.exec("INSERT INTO t(v) VALUES ('one'), ('two')")
    writer.exec("INSERT INTO t(v) VALUES ('three')")
    expect(fs.existsSync(`${file}-wal`)).toBe(true)
    expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(0)
    const before = names(dir)
    expect(rowCountViaOpen(file)).toBe(3)
    expect(names(dir)).toEqual(before)
  })

  it('keeps the read lock on a rollback-journal database, so a writer cannot tear the read', () => {
    const file = path.join(root, 'rb.db')
    const setup = new Database(file)
    setup.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
    setup.exec("INSERT INTO t(v) VALUES ('one'), ('two'), ('three')")
    setup.close()
    const reader = openReadonlySqlite(file)
    const writer = new Database(file, { timeout: 0 })
    open.push(writer)
    try {
      const rows = reader.prepare('SELECT v FROM t ORDER BY id').iterate()
      expect((rows.next().value as { v: string }).v).toBe('one')
      expect(() => writer.exec("INSERT INTO t(v) VALUES ('four')")).toThrow(/locked|busy/i)
    } finally {
      reader.close()
    }
    writer.exec("INSERT INTO t(v) VALUES ('four')")
    expect(names(root)).toEqual(['rb.db'])
  })

  it('opens a database with a hot -journal the way a plain read-only open does, not immutable', () => {
    const src = path.join(root, 'src')
    fs.mkdirSync(src)
    const file = path.join(src, 'j.db')
    const writer = new Database(file)
    open.push(writer)
    writer.pragma('journal_mode = DELETE')
    writer.pragma('page_size = 1024')
    writer.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
    writer.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO t(v) SELECT 'row' || i FROM n")
    writer.pragma('cache_size = 2')
    writer.exec('BEGIN')
    writer.exec("UPDATE t SET v = 'changed-' || id || '-' || hex(randomblob(200))")
    expect(fs.existsSync(`${file}-journal`)).toBe(true)
    const hot = path.join(root, 'hot')
    fs.mkdirSync(hot)
    const copy = path.join(hot, 'j.db')
    fs.copyFileSync(file, copy)
    fs.copyFileSync(`${file}-journal`, `${copy}-journal`)
    writer.exec('ROLLBACK')

    const attempt = (db: () => SqliteDatabase): { rows: string[] } | { error: string } => {
      try {
        const conn = db()
        try {
          return { rows: (conn.prepare('SELECT v FROM t ORDER BY id LIMIT 3').all() as Array<{ v: string }>).map((r) => r.v) }
        } finally {
          conn.close()
        }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
    const plain = attempt(() => new Database(copy, { readonly: true, fileMustExist: true }))
    const ours = attempt(() => openReadonlySqlite(copy))
    expect(ours).toEqual(plain)
    expect(fs.existsSync(`${copy}-journal`)).toBe(true)
    const immutable = attempt(() => new Database(copy, { readonly: true, fileMustExist: true, immutable: true }))
    expect(immutable).not.toEqual(plain)
  })
})
