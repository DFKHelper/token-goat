/** A database made by a build without FTS5 is stamped as done and never gets its search tables on a later open; doctor names them and doctor --repair rebuilds them. Fixture provenance: HAND-DERIVED, the no-FTS state is the schema with both mirrors dropped (the state a failed FTS_SQL leaves), and FTS5 is present because this suite's SQLite creates them on a fresh database. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkSearchTables, missingSearchTables, repairSearchTables } from '../src/cli_doctor_index.js'
import { closeAllDbs, getDb } from '../src/db.js'
import Database from '../src/sqlite_driver.js'

describe('search tables missing from a database made without FTS5', () => {
  let dir: string
  let dbPath: string

  /** A current-version database with both search mirrors removed, which is what a no-FTS build leaves behind, plus one symbol that a rebuild must index. */
  function makeFtsLessDb(): void {
    const fresh = getDb(dbPath)
    fresh
      .prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, 1, 1, ?, ?)')
      .run('a.ts', 'hanoiCity', 'function', 'Ha Noi and Viet Nam', '')
    closeAllDbs()
    const raw = new Database(dbPath)
    raw.exec('DROP TABLE symbols_fts; DROP TABLE cache_recall_fts;')
    raw.close()
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-fts-'))
    dbPath = path.join(dir, 'global.db')
  })

  afterEach(() => {
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('stays missing across a reopen, so no work is added to opening', () => {
    makeFtsLessDb()
    getDb(dbPath)
    closeAllDbs()

    expect(missingSearchTables(dbPath)).toEqual(['symbols_fts', 'cache_recall_fts'])
  })

  it('has doctor name each missing table when FTS5 is present', () => {
    makeFtsLessDb()

    const result = checkSearchTables(dbPath)

    expect(result.status).toBe('warn')
    expect(result.message).toContain('symbols_fts')
    expect(result.message).toContain('cache_recall_fts')
    expect(result.message).toContain('doctor --repair')
  })

  it('reports a healthy database as ok and a missing file as nothing to check', () => {
    getDb(dbPath)
    closeAllDbs()

    expect(checkSearchTables(dbPath).status).toBe('ok')
    expect(checkSearchTables(path.join(dir, 'absent.db')).status).toBe('ok')
  })

  it('rebuilds both tables on repair so a search over existing rows finds them', () => {
    makeFtsLessDb()

    const note = repairSearchTables(dbPath)

    expect(note).toContain('symbols_fts')
    expect(missingSearchTables(dbPath)).toEqual([])
    const conn = getDb(dbPath)
    expect((conn.prepare("SELECT count(*) c FROM symbols_fts WHERE symbols_fts MATCH 'hanoiCity'").get() as { c: number }).c).toBe(1)
  })

  it('leaves a healthy database alone on repair', () => {
    getDb(dbPath)
    closeAllDbs()

    expect(repairSearchTables(dbPath)).toBeNull()
  })
})
