/** Provenance: HAND-DERIVED. Every vector is the query vector itself (distance 0) for out-of-project rows, and the in-project rows are the same vector, so ranking is decided by the stored file path and line, not by luck. The share thresholds (1/8 and the boundary at exactly 8x the project's rows) are the product constant under test, so the boundary rows are written from the arithmetic, not read from the implementation. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, ensureEmbeddingProvenance, insertChunkVector, setPipelineFnForTesting } from '../src/embeddings.js'
import { EXACT_FIRST_MAX_SHARE, searchSemantic } from '../src/semantic_query.js'
import { clearModuleCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'

function vec0Working(): boolean {
  const req = createRequire(import.meta.url)
  try {
    const sqliteVec = req('sqlite-vec') as { load: (db: unknown) => void }
    const probe = new Database(':memory:')
    sqliteVec.load(probe)
    probe.prepare('SELECT vec_version()').get()
    probe.close()
    return true
  } catch {
    return false
  }
}

const canExerciseVec0 = vec0Working()

let TMP: string

/** Seeds `inProject` chunks under c:/rootA and `outside` chunks under c:/rootB, all at the query vector. */
function seedIndex(dbFile: string, inProject: number, outside: number): ReturnType<typeof getDb> {
  const db = getDb(path.join(TMP, dbFile))
  ensureEmbeddingProvenance(db)
  const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
  const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
  const same = Array.from<number>({ length: DEFAULT_DIM }).fill(0.01)
  db.transaction(() => {
    for (let i = 0; i < outside; i++) {
      const row = chunkStmt.run(`c:/rootB/file${String(i)}.ts`, 1, 1, `rootB chunk ${String(i)}`, 'code')
      insertChunkVector(vecStmt, row.lastInsertRowid, same)
    }
    for (let i = 0; i < inProject; i++) {
      const row = chunkStmt.run(`c:/rootA/file${String(i)}.ts`, 1, 1, `rootA chunk ${String(i)}`, 'code')
      insertChunkVector(vecStmt, row.lastInsertRowid, same)
    }
  })()
  return db
}

function stubQueryVector(): void {
  const queryVec = new Float32Array(DEFAULT_DIM).fill(0.01)
  setPipelineFnForTesting(vi.fn(async () => vi.fn(async () => ({ data: queryVec }))))
}

/** Every SQL text the search prepared on this connection, so a test can tell the ANN scan from the exact project query. */
function preparedSql(db: ReturnType<typeof getDb>, run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(db, 'prepare')
  return run().then(() => spy.mock.calls.map((call) => String(call[0])))
}

describe.skipIf(!canExerciseVec0)('semantic search takes the exact project path for a small share of the index', () => {
  beforeEach(() => {
    clearModuleCaches()
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sem-exactfirst-'))
    stubQueryVector()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    setPipelineFnForTesting(null)
    closeAllDbs()
    clearModuleCaches()
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('runs no ANN scan when the project is far below the share of the index', async () => {
    // 10 project rows in 210 total: 10 * 8 = 80 <= 210, so the share is well under 1/8.
    const db = seedIndex('small-share.db', 10, 200)

    const sql = await preparedSql(db, () => searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA'))

    expect(sql.some((s) => s.includes('MATCH'))).toBe(false)
  })

  it('still runs the ANN scan when the project holds more than the share of the index', async () => {
    // 20 project rows in 120 total: 20 / 120 is above 1/8, so the exact query alone is not used.
    const db = seedIndex('large-share.db', 20, 100)

    const sql = await preparedSql(db, () => searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA'))

    expect(sql.some((s) => s.includes('MATCH'))).toBe(true)
  })

  it('treats a project at exactly the share as small, and one row over it as large', async () => {
    // The boundary is inclusive: 10 rows against 80 total is exactly 1/8, 10 rows against 79 total is not.
    expect(EXACT_FIRST_MAX_SHARE).toBe(1 / 8)
    const atShare = seedIndex('at-share.db', 10, 70)
    const overShare = seedIndex('over-share.db', 10, 69)

    const atSql = await preparedSql(atShare, () => searchSemantic(atShare, 'anything', 3, undefined, 1.2, 'c:/rootA'))
    const overSql = await preparedSql(overShare, () => searchSemantic(overShare, 'anything', 3, undefined, 1.2, 'c:/rootA'))

    expect(atSql.some((s) => s.includes('MATCH'))).toBe(false)
    expect(overSql.some((s) => s.includes('MATCH'))).toBe(true)
  })

  it('returns the same chunks in the same order on every call for a small project', async () => {
    // Every row is at distance 0, so ordering is decided by the exact query's tie-break and must not change between calls.
    const db = seedIndex('same-order.db', 12, 300)

    const hits = await searchSemantic(db, 'anything', 5, undefined, 1.2, 'c:/rootA')

    expect(hits).toHaveLength(5)
    expect(hits.every((h) => h.filePath.startsWith('c:/rootA/'))).toBe(true)
    const again = await searchSemantic(db, 'anything', 5, undefined, 1.2, 'c:/rootA')
    expect(again.map((h) => h.filePath)).toEqual(hits.map((h) => h.filePath))
  })

  it('returns as many hits as asked for when the small project holds more rows than topK', async () => {
    // Re-ranking is handed the widest field the exact query can produce, so a larger topK is not cut short by an earlier, narrower pass.
    const db = seedIndex('wide-small.db', 40, 400)

    const hits = await searchSemantic(db, 'anything', 30, undefined, 1.2, 'c:/rootA')

    expect(hits).toHaveLength(30)
  })
})
