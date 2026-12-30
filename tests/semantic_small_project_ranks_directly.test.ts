/** A project no larger than the exact pass accepts is ranked directly, without the machine-wide ANN scan. Fixture provenance: HAND-DERIVED (vectors are the query vector with one component moved by a known amount, so each distance is known without running the code). */
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, ensureEmbeddingProvenance, insertChunkVector, setPipelineFnForTesting } from '../src/embeddings.js'
import { fetchScopedHits, searchSemantic } from '../src/semantic_query.js'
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

let TMP: string
const BASE = 0.01

function seed(name: string, inside: number, outside: number): ReturnType<typeof getDb> {
  const db = getDb(path.join(TMP, name))
  ensureEmbeddingProvenance(db)
  const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
  const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
  db.transaction(() => {
    const add = (file: string, text: string, shift: number): void => {
      const v = Array.from<number>({ length: DEFAULT_DIM }).fill(BASE)
      v[0] = BASE + shift
      const row = chunkStmt.run(file, 1, 1, text, 'code')
      insertChunkVector(vecStmt, row.lastInsertRowid, v)
    }
    for (let i = 0; i < outside; i++) add(`c:/rootB/f${String(i)}.ts`, `other ${String(i)}`, 0.001 * i)
    for (let i = 0; i < inside; i++) add(`c:/rootA/f${String(i)}.ts`, `mine ${String(i)}`, 0.05 + 0.01 * i)
  })()
  return db
}

function stubQueryVector(): void {
  const queryVec = new Float32Array(DEFAULT_DIM).fill(BASE)
  setPipelineFnForTesting(vi.fn(async () => vi.fn(async () => ({ data: queryVec }))))
}

describe.skipIf(!vec0Working())('a small project is ranked directly', () => {
  beforeEach(() => {
    clearModuleCaches()
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sem-direct-'))
  })
  afterEach(() => {
    setPipelineFnForTesting(null)
    closeAllDbs()
    clearModuleCaches()
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('runs no machine-wide scan for a project under the exact-pass limit', async () => {
    stubQueryVector()
    const db = seed('small.db', 6, 40)
    const prepare = vi.spyOn(db, 'prepare')
    const hits = await searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA')
    expect(hits.map((h) => h.filePath)).toEqual(['c:/rootA/f0.ts', 'c:/rootA/f1.ts', 'c:/rootA/f2.ts'])
    const scans = prepare.mock.calls.map((c) => String(c[0])).filter((sql) => /\bMATCH\b/.test(sql))
    expect(scans, 'the ANN scan ran although the project fits the exact pass').toHaveLength(0)
  })

  it('keeps every hit the scan would have found, before re-ranking', async () => {
    stubQueryVector()
    const db = seed('subset.db', 12, 40)
    const q = Array.from<number>({ length: DEFAULT_DIM }).fill(BASE)
    const old = fetchScopedHits(db, q, 400, 1.2, 'c:/rootA').hits.map((h) => h.filePath)
    const now = (await searchSemantic(db, 'anything', 50, undefined, 1.2, 'c:/rootA')).map((h) => h.filePath)
    expect(old.length).toBeGreaterThan(0)
    for (const file of old) expect(now).toContain(file)
  })

  it('still scans when no project root is given', async () => {
    stubQueryVector()
    const db = seed('norootdir.db', 6, 10)
    const prepare = vi.spyOn(db, 'prepare')
    await searchSemantic(db, 'anything', 3, undefined, 1.2)
    expect(prepare.mock.calls.some((c) => /\bMATCH\b/.test(String(c[0])))).toBe(true)
  })
})
