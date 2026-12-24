/** Guard: a project-scoped semantic search must keep working once the machine-wide index outgrows the ANN scan's own row ceiling. `global.db` is shared by every project on the machine and vec0 has no partition column, so the ANN scan cannot be scoped: `searchSemantic` over-fetches candidates, filters them by project root afterwards, and grows `k` when too few survive. The growth was bounded only by the table's row count, on the reasoning that a fixed candidate ceiling is the cap-before-predicate shape and that the data itself should decide when to stop. sqlite-vec disagrees: it refuses `k` above 4096 with an error rather than truncating, so the escalation 100 -> 300 -> 900 -> 2700 -> 8100 throws on its fourth retry, and the caller reports semantic matching as unavailable for the whole query. The bound the code declined to place was enforced as an exception instead. Measured through the shipping bundle before the fix, against this machine's own index (209,208 chunk rows): indexing a one-file project and asking for its only symbol in words returned `Matching on meaning is off (k value in knn query too large, provided 8100 and the limit is 4096)` followed by no matches at all. An indexed, embedded, in-project answer came back as nothing. The fix clamps the scan at the ceiling and, when that is still not enough, ranks the project's own chunks exactly instead -- predicate first, then cap, which is what the backfill was reaching for and could not express through an unscoped scan. Both halves are required here: 4,200 out-of-project chunks sit closer than the answer, so a clamp alone would return an empty result rather than an error. HAND-DERIVED: every vector is constructed so the ranking is arithmetic rather than luck. Out-of-project chunks get the query vector exactly (distance 0); the single in-project chunk differs in one component by 0.01, so its L2 distance is 0.01 exactly and the last test can check the reported distance against a number computed here rather than read off the implementation. The 4096 ceiling is CAPTURE, quoted from sqlite-vec's own refusal. */
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../../src/db.js'
import { DEFAULT_DIM, ensureEmbeddingProvenance, insertChunkVector, setPipelineFnForTesting } from '../../src/embeddings.js'
import { fetchScopedExactHits, MAX_OVER_FETCH, searchSemantic, VEC_MAX_K } from '../../src/semantic_query.js'
import { clearModuleCaches } from '../../src/reset.js'
import Database from '../../src/sqlite_driver.js'

function vec0Working(): boolean {
  const req = createRequire(import.meta.url)
  try {
    req.resolve('sqlite-vec')
  } catch {
    return false
  }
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

/** sqlite-vec's own ceiling, written out here rather than imported: a fixture sized from the constant under test would resize itself along with a wrong value for it, and a fixture that computes to nothing still reports green. The first test below holds this number to what the library actually does, and the second holds the product's constant to this number. */
const ANN_K_CEILING = 4096

/** Past the ANN ceiling, so the retry schedule both overruns what sqlite-vec accepts and cannot reach the answer even at the largest scan it does accept. */
const OUTSIDE_CHUNKS = ANN_K_CEILING + 104

/** Filler rows of the answer's own project, farther than the answer. With OUTSIDE_CHUNKS out of project, the project must exceed OUTSIDE_CHUNKS / 7 (600) rows to hold more than EXACT_FIRST_MAX_SHARE of the index, so the ANN scan under test is taken rather than the exact project query. */
const FILLER_CHUNKS = 620

/** The one component the in-project vector differs by, which is therefore its exact L2 distance from the query. */
const PERTURBATION = 0.01

let TMP: string

function seed(dbFile: string, opts: { withTarget: boolean; filler?: boolean }): ReturnType<typeof getDb> {
  const db = getDb(path.join(TMP, dbFile))
  ensureEmbeddingProvenance(db)
  const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
  const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
  const exact = Array.from<number>({ length: DEFAULT_DIM }).fill(0.01)

  db.transaction(() => {
    for (let i = 0; i < OUTSIDE_CHUNKS; i++) {
      const row = chunkStmt.run(`c:/rootB/file${String(i)}.ts`, 1, 1, `rootB chunk ${String(i)}`, 'code')
      insertChunkVector(vecStmt, row.lastInsertRowid, exact)
    }
    if (opts.withTarget) {
      const perturbed = [...exact]
      perturbed[0] = exact[0]! + PERTURBATION
      const target = chunkStmt.run('c:/rootA/only.ts', 1, 1, 'THE ONE ROOTA CHUNK', 'code')
      insertChunkVector(vecStmt, target.lastInsertRowid, perturbed)
    }
    if (opts.withTarget || opts.filler === true) {
      // 2.0 from the query, beyond the 1.2 threshold the tests pass: counted toward the project's share, never a hit.
      const far = [...exact]
      far[0] = exact[0]! + 2
      for (let i = 0; i < FILLER_CHUNKS; i++) {
        const row = chunkStmt.run(`c:/rootA/filler${String(i)}.ts`, 1, 1, `rootA filler ${String(i)}`, 'code')
        insertChunkVector(vecStmt, row.lastInsertRowid, far)
      }
    }
  })()

  return db
}

function stubQueryVector(): void {
  const queryVec = new Float32Array(DEFAULT_DIM).fill(0.01)
  setPipelineFnForTesting(vi.fn(async () => vi.fn(async () => ({ data: queryVec }))))
}

describe.skipIf(!canExerciseVec0)('semantic search on an index past the ANN ceiling', () => {
  beforeEach(() => {
    clearModuleCaches()
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sem-annceiling-'))
  })

  afterEach(() => {
    setPipelineFnForTesting(null)
    closeAllDbs()
    clearModuleCaches()
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('refuses a scan wider than the ceiling, which is why the ceiling has to be respected rather than discovered', () => {
    // CAPTURE, and the reason this whole file exists: the library answers an oversized scan with an exception, not with the truncation a bound normally gets.
    const db = seed('ceiling-probe.db', { withTarget: false })
    const vec = Buffer.from(new Float32Array(DEFAULT_DIM).fill(0.01).buffer)
    const scan = (k: number): unknown[] => db.prepare('SELECT rowid FROM chunk_vectors WHERE embedding MATCH ? AND k = ?').all(vec, k)
    expect(scan(ANN_K_CEILING)).toHaveLength(ANN_K_CEILING)
    expect(() => scan(ANN_K_CEILING + 1)).toThrow(/k value in knn query too large/)
  })

  it('is the number the search actually clamps to, so an upgrade that moves the ceiling cannot pass silently', () => {
    expect(VEC_MAX_K).toBe(ANN_K_CEILING)
  })

  it('finds the in-project chunk when every closer chunk belongs to another project and the index is larger than the ceiling', async () => {
    stubQueryVector()
    const db = seed('past-ceiling.db', { withTarget: true })

    const hits = await searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA')

    // Before the fix this threw instead of returning, and the caller turned the throw into "matching on meaning is off". An empty result is no better: the caller cannot tell it from a project with nothing to match.
    expect(hits.length, `scoped search returned nothing while c:/rootA/only.ts sat behind ${String(OUTSIDE_CHUNKS)} closer out-of-project chunks`).toBeGreaterThan(0)
    expect(hits[0]?.filePath).toBe('c:/rootA/only.ts')
    expect(hits.some((h) => h.filePath.includes('rootB'))).toBe(false)
  })

  it('reports the same distance the scan would, so the fallback cannot quietly change what the threshold means', async () => {
    // The scan ranks by vec0's MATCH distance, which is L2 -- the table is declared with no distance_metric. A fallback ranking by cosine would order these fixtures identically and still be wrong: every stored vector is unit-normalized only after the model runs, and the maxDistance callers pass is an L2 number. One component differs by 0.01, so 0.01 is the whole distance.
    stubQueryVector()
    const db = seed('distance.db', { withTarget: true })

    const hits = await searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA')

    expect(hits[0]?.distance).toBeCloseTo(PERTURBATION, 5)
  })

  it('is not crowded out by in-project rows whose stored vector holds a NaN', async () => {
    // The row limit has to run after the distance test, not before it. A NaN component makes the distance SQL NULL, NULL sorts ahead of every real distance under ASC, and a limit applied first is spent entirely on rows that are not matches -- a filter in JavaScript afterwards cannot recover what the query already discarded. The count is what makes this bite: a page the poisoned rows do not fill leaves room for the answer behind them, and MAX_OVER_FETCH is the ceiling on how wide that page can ever be, so seeding past it is the only size that holds whatever the over-fetch arithmetic becomes.
    stubQueryVector()
    const db = seed('poisoned.db', { withTarget: true })
    const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
    const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
    const poison = Buffer.from(new Float32Array(DEFAULT_DIM).fill(Number.NaN).buffer)
    db.transaction(() => {
      for (let i = 0; i < MAX_OVER_FETCH + 8; i++) {
        // Inserted raw rather than through insertChunkVector, which refuses a non-finite vector outright. Rows like these were written by earlier builds and are still on disk.
        const row = chunkStmt.run(`c:/rootA/poisoned${String(i)}.ts`, 1, 1, `poisoned ${String(i)}`, 'code')
        vecStmt.run(BigInt(row.lastInsertRowid), poison)
      }
    })()

    const hits = await searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA')

    expect(hits.map((h) => h.filePath)).toEqual(['c:/rootA/only.ts'])
  })

  it('hands re-ranking the same width of field the scan would have, not the narrower over-fetch', async () => {
    // Re-ranking is not distance-only: it scores verbatim overlap and path priority, so which rows it is shown decides which row wins. A scan at full width can show it as many as VEC_MAX_K scoped rows, and a fallback that showed it MAX_OVER_FETCH would answer the same query differently for a reason unrelated to why the fallback was taken. Arithmetic rather than a judgement call about re-ranking's strength: ask for more results than the over-fetch can hold, and count what comes back.
    const wanted = MAX_OVER_FETCH + 20
    stubQueryVector()
    const db = seed('pool-width.db', { withTarget: false, filler: true })
    const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
    const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
    const perturbed = Array.from<number>({ length: DEFAULT_DIM }).fill(0.01)
    perturbed[0] = 0.01 + PERTURBATION
    db.transaction(() => {
      for (let i = 0; i < wanted; i++) {
        const row = chunkStmt.run(`c:/rootA/file${String(i)}.ts`, 1, 1, `rootA chunk ${String(i)}`, 'code')
        insertChunkVector(vecStmt, row.lastInsertRowid, perturbed)
      }
    })()

    const hits = await searchSemantic(db, 'anything', wanted, undefined, 1.2, 'c:/rootA')

    expect(hits).toHaveLength(wanted)
  })

  it('orders rows that share a distance the same way every time', () => {
    // ORDER BY distance alone leaves SQLite free to return any subset of rows sharing a boundary distance, and re-ranking then scores whichever subset it happened to get -- so the same query can answer differently on two runs of the same database. Every vector here is identical, so distance decides nothing and the tie-break decides everything.
    const db = getDb(path.join(TMP, 'ties.db'))
    ensureEmbeddingProvenance(db)
    const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
    const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
    const same = Array.from<number>({ length: DEFAULT_DIM }).fill(0.01)
    // Inserted out of order, and with the later line of the earlier path last, so neither insertion order nor rowid can produce the expected answer by coincidence.
    db.transaction(() => {
      for (const [file, line] of [['c:/rootA/c.ts', 1], ['c:/rootA/a.ts', 9], ['c:/rootA/b.ts', 1], ['c:/rootA/a.ts', 2]] as const) {
        const row = chunkStmt.run(file, line, line, `tied ${file}:${String(line)}`, 'code')
        insertChunkVector(vecStmt, row.lastInsertRowid, same)
      }
    })()

    const hits = fetchScopedExactHits(db, same, 3, 1.2, 'c:/rootA')

    expect(hits.map((h) => `${h.filePath}:${String(h.startLine)}`)).toEqual(['c:/rootA/a.ts:2', 'c:/rootA/a.ts:9', 'c:/rootA/b.ts:1'])
  })

  it('orders rows that share a distance, a path and a start line, which path and line alone cannot separate', () => {
    // `chunks` carries no uniqueness constraint on (file_path, start_line), so one file can hold several chunks beginning on the same line -- a long line split across chunks, or two kinds extracted from one construct. Ordering by path and line leaves those tied, and a LIMIT cutting through the tie takes whichever subset the sorter produced. The fixture is deliberately larger than the limit so the cut lands mid-tie rather than past the end of the rows.
    const TIED = 200
    const db = getDb(path.join(TMP, 'same-line-ties.db'))
    ensureEmbeddingProvenance(db)
    const chunkStmt = db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)')
    const vecStmt = db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)')
    const same = Array.from<number>({ length: DEFAULT_DIM }).fill(0.01)
    db.transaction(() => {
      for (let i = 0; i < TIED; i++) {
        const row = chunkStmt.run('c:/rootA/one.ts', 7, 7, `tied chunk ${String(i)}`, 'code')
        insertChunkVector(vecStmt, row.lastInsertRowid, same)
      }
    })()

    const half = TIED / 2
    const first = fetchScopedExactHits(db, same, half, 1.2, 'c:/rootA').map((h) => h.text)

    // The rows are indistinguishable on every column the order names except the row id, so this is the id order -- and asking twice has to give the same half of the tie, which is the property a caller actually depends on. Stated plainly: removing `id ASC` from the query does NOT turn this test red today, because the plan reaches these rows through an index and hands them back in row-id order regardless. The clause makes the ordering total rather than dependent on that, and this test pins the property a plan change would break, not the clause.
    expect(first).toEqual(Array.from({ length: half }, (_, i) => `tied chunk ${String(i)}`))
    expect(fetchScopedExactHits(db, same, half, 1.2, 'c:/rootA').map((h) => h.text)).toEqual(first)
  })

  it('still returns nothing for a project that has no chunk at all, so the case above is not passing by accident', async () => {
    // Calibration in the other direction. A fallback that scanned the whole table instead of the project's slice of it would answer this one with rootB rows.
    stubQueryVector()
    const db = seed('empty-scope.db', { withTarget: false })

    expect(await searchSemantic(db, 'anything', 3, undefined, 1.2, 'c:/rootA')).toHaveLength(0)
  })

  it('excludes an in-project chunk that sits beyond maxDistance, so the fallback keeps the threshold it inherited', async () => {
    stubQueryVector()
    const db = seed('threshold.db', { withTarget: true })

    // The target's distance is exactly PERTURBATION, so a threshold just under it must exclude it and a threshold just over it must not.
    expect(await searchSemantic(db, 'anything', 3, undefined, PERTURBATION / 2, 'c:/rootA')).toHaveLength(0)
    expect(await searchSemantic(db, 'anything', 3, undefined, PERTURBATION * 2, 'c:/rootA')).toHaveLength(1)
  })
})
