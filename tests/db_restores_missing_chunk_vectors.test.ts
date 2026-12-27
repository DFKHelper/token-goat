// HAND-DERIVED: a database first created while sqlite-vec could not load is stamped current with no chunk_vectors; the next open with sqlite-vec creates the table and clears the embed stamps that claimed vectors.
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb, SCHEMA_VERSION } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import { foldCase } from '../src/util.js'

const requireHere = createRequire(import.meta.url)
let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-restore-vec-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function vecTableCount(dbPath: string): number {
  const raw = new Database(dbPath)
  try {
    return (raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'chunk_vectors'").get() as { n: number }).n
  } finally {
    raw.close()
  }
}

/** A current-version database with a stamped file and no chunk_vectors table: the state a create without sqlite-vec leaves. */
function databaseWithoutVectors(): string | null {
  const dbPath = path.join(TMP, 'index.db')
  try {
    getDb(dbPath).prepare('SELECT rowid FROM chunk_vectors LIMIT 1').get()
  } catch {
    return null
  }
  getDb(dbPath).prepare("INSERT INTO files (path, sha, embed_sha) VALUES ('/p/a.ts', 'sha-a', 'sha-a')").run()
  closeAllDbs()
  const raw = new Database(dbPath)
  try {
    raw.function('TG_LOWER', { deterministic: true }, (value: unknown) => (value === null ? null : foldCase(String(value))))
    ;(requireHere('sqlite-vec') as { load: (db: unknown) => void }).load(raw)
    raw.exec('DROP TABLE chunk_vectors')
  } finally {
    raw.close()
  }
  expect(vecTableCount(dbPath)).toBe(0)
  return dbPath
}

const vecLoads = ((): boolean => {
  const probe = new Database(':memory:')
  try {
    ;(requireHere('sqlite-vec') as { load: (db: unknown) => void }).load(probe)
    return true
  } catch {
    return false
  } finally {
    probe.close()
  }
})()

describe('a database that lost its vector table', () => {
  it.skipIf(!vecLoads)('gets the table back when sqlite-vec loads, and its files are eligible for embedding again', () => {
    const dbPath = databaseWithoutVectors()
    expect(dbPath, 'the database opened with sqlite-vec').not.toBeNull()
    if (dbPath === null) return
    const db = getDb(dbPath)
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'chunk_vectors'").get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT embed_sha FROM files').get()).toEqual({ embed_sha: null })
    expect(Number(db.pragma('user_version', { simple: true })), 'the schema version is not raised').toBe(SCHEMA_VERSION)
  })

  it.skipIf(!vecLoads)('opens a healthy database with no write and keeps an existing stamp', () => {
    const dbPath = path.join(TMP, 'healthy.db')
    expect(getDb(dbPath).prepare('SELECT rowid FROM chunk_vectors LIMIT 1').get()).toBeUndefined()
    getDb(dbPath).prepare("INSERT INTO files (path, sha, embed_sha) VALUES ('/p/a.ts', 'sha-a', 'sha-a')").run()
    closeAllDbs()
    const before = fs.statSync(dbPath).mtimeMs
    const db = getDb(dbPath)
    expect(db.prepare('SELECT embed_sha FROM files').get()).toEqual({ embed_sha: 'sha-a' })
    closeAllDbs()
    expect(fs.statSync(dbPath).mtimeMs, 'the open wrote nothing to the file').toBe(before)
  })
})
