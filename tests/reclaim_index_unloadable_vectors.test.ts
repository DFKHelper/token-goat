// HAND-DERIVED: the unloadable module is made by making sqlite-vec's `load` throw after the real open created the vec0 table; with the module absent, any statement on that table fails with `no such module: vec0` (shown on a scratch database this run), the failure that rolled the whole rebuild back.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { reclaimIndex, reclaimNotes } from '../src/index_reclaim.js'
import Database from '../src/sqlite_driver.js'

const sqliteVec = createRequire(import.meta.url)('sqlite-vec') as { load: (db: unknown) => void }
let loadSpy: MockInstance
let TMP: string
let dbPath: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reclaim-vec-'))
  dbPath = path.join(TMP, 'index.db')
  const db = getDb(dbPath)
  db.prepare('INSERT INTO files (path, sha, embed_sha) VALUES (?, ?, ?)').run('c:/p/a.ts', 'sha-a', 'sha-a')
  db.prepare('INSERT INTO chunks (file_path, start_line, end_line, kind, text) VALUES (?, ?, ?, ?, ?)').run('c:/p/a.ts', 1, 2, 'window', 'chunk text')
  db.prepare("INSERT INTO symbols (file_path, name, kind, line_start, line_end) VALUES ('c:/p/a.ts', 'f', 'function', 1, 2)").run()
  closeAllDbs()
  // From here on every open fails to load sqlite-vec, while the vec0 table the real open created stays in the file.
  loadSpy = vi.spyOn(sqliteVec, 'load').mockImplementation(() => {
    throw new Error('sqlite-vec cannot be loaded')
  })
})

afterEach(() => {
  loadSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function rowCount(table: string): number {
  const raw = new Database(dbPath)
  try {
    return (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  } finally {
    raw.close()
  }
}

describe('reclaim-index when the vector table cannot be opened', () => {
  it('rebuilds the other tables, leaves chunks and the vector table alone, and says so', () => {
    const result = reclaimIndex(dbPath, { rebuild: true })

    expect(rowCount('symbols')).toBe(0)
    expect(rowCount('chunks')).toBe(1)
    expect(result.vectorsKept).toBe(true)
    expect(result.dropped['chunk_vectors']).toBeUndefined()
    expect(reclaimNotes(result, 'index.db').join('\n')).toMatch(/no vector was dropped/)
  })

  it('refuses an embeddings-only clear with a message and drops nothing', () => {
    expect(() => reclaimIndex(dbPath, { embeddingsOnly: true })).toThrow(/no vector was dropped/)
    expect(rowCount('chunks')).toBe(1)
  })
})
