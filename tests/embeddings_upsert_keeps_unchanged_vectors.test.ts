// Provenance: HAND-DERIVED. Chunks are literal objects and the vector for a text is computed by the test itself from the text's characters through the pipeline test seam (setPipelineFnForTesting), so a stored row that carries another text's vector is visible. The runtime-availability probe is mocked true because the model files are not needed. Needs the optional sqlite-vec extension, so it skips cleanly without it.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as embedRuntime from '../src/embed_runtime.js'

vi.mock('../src/embed_runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof embedRuntime>()),
  isRuntimeAvailable: () => true,
}))

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, deleteFileEmbeddings, embeddingProvenance, ensureEmbeddingProvenance, setPipelineFnForTesting, upsertChunks } from '../src/embeddings.js'
import type { Chunk } from '../src/embeddings.js'
import { searchSemantic } from '../src/semantic_query.js'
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

// A distinct, finite, text-dependent vector: component i is a function of the text's length and sum of char codes.
function vectorOf(text: string): Float32Array {
  let sum = 0
  for (let i = 0; i < text.length; i++) sum += text.charCodeAt(i)
  return Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((sum + i * 7 + text.length) % 1000) / 1000 + 0.001)
}

let TMP: string
let embedded: string[]
let failOn: string | null
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-keep-vectors-'))
  embedded = []
  failOn = null
  setPipelineFnForTesting((async () => async (text: string) => {
    if (failOn !== null && text === failOn) throw new Error('model refused this text')
    embedded.push(text)
    return { data: vectorOf(text) }
  }) as never)
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
})

afterEach(() => {
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  setPipelineFnForTesting(null)
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const FILE = 'src/a.ts'
const chunk = (startLine: number, endLine: number, text: string): Chunk => ({ filePath: FILE, startLine, endLine, text, kind: 'code' })
const T = (n: number): string => `export function fn${n}(): number { return ${n} }\n`.repeat(3)

type Row = { start_line: number; end_line: number; text: string; embedding: Buffer }

function rows(db: ReturnType<typeof getDb>): Row[] {
  const ids = db.prepare('SELECT id FROM chunks WHERE file_path = ? ORDER BY start_line, id').pluck().all(FILE) as number[]
  return ids.map((id) => {
    const meta = db.prepare('SELECT start_line, end_line, text FROM chunks WHERE id = ?').get(id) as Omit<Row, 'embedding'>
    const embedding = db.prepare('SELECT embedding FROM chunk_vectors WHERE rowid = ?').pluck().get(BigInt(id)) as Buffer
    return { ...meta, embedding }
  })
}

const asFloats = (b: Buffer): number[] => Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4))
const expectedBytes = (text: string): number[] => Array.from(vectorOf(text))

function setup(): ReturnType<typeof getDb> {
  const db = getDb(path.join(TMP, 'index.db'))
  db.prepare('INSERT INTO files (path, sha, mtime) VALUES (?, ?, 0)').run(FILE, 'sha-1')
  return db
}

describe('upsertChunks keeps the vectors of text it already holds', () => {
  it.skipIf(!vec0Working())('forgets where the vectors of a removed file came from, and keeps the record of the other file', async () => {
    const db = setup()
    db.prepare('INSERT INTO files (path, sha, mtime) VALUES (?, ?, 0)').run('src/b.ts', 'sha-b')
    expect(await upsertChunks(db, [chunk(1, 3, T(1))], 'sha-1')).toBe('embedded')
    expect(await upsertChunks(db, [{ ...chunk(1, 3, T(2)), filePath: 'src/b.ts' }], 'sha-b')).toBe('embedded')
    const origins = (): unknown[] => db.prepare('SELECT file_path FROM embedding_vector_origin ORDER BY file_path').pluck().all()
    expect(origins()).toEqual([FILE, 'src/b.ts'])

    deleteFileEmbeddings(db, FILE)

    expect(origins()).toEqual(['src/b.ts'])
  })

  it.skipIf(!vec0Working())('embeds only the changed text after a one-line edit, and every row still carries its own text vector', async () => {
    const db = setup()
    const before = [chunk(1, 3, T(1)), chunk(4, 6, T(2)), chunk(7, 9, T(3)), chunk(10, 12, T(4))]
    expect(await upsertChunks(db, before, 'sha-1')).toBe('embedded')
    expect(embedded).toHaveLength(4)
    embedded.length = 0

    const after = [before[0]!, before[1]!, chunk(7, 9, T(33)), before[3]!]
    expect(await upsertChunks(db, after, 'sha-1')).toBe('embedded')

    expect(embedded).toEqual([T(33)])
    const stored = rows(db)
    expect(stored.map((r) => r.text)).toEqual(after.map((c) => c.text))
    for (const r of stored) expect(asFloats(r.embedding)).toEqual(expectedBytes(r.text))
  })

  it.skipIf(!vec0Working())('gives a chunk that moved down the file its new line numbers with its old vector', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    embedded.length = 0

    await upsertChunks(db, [chunk(1, 2, T(9)), chunk(5, 7, T(1)), chunk(8, 10, T(2))], 'sha-1')

    expect(embedded).toEqual([T(9)])
    const stored = rows(db)
    expect(stored.map((r) => [r.start_line, r.end_line, r.text])).toEqual([[1, 2, T(9)], [5, 7, T(1)], [8, 10, T(2)]])
    for (const r of stored) expect(asFloats(r.embedding)).toEqual(expectedBytes(r.text))
  })

  it.skipIf(!vec0Working())('loads no model when every text is already stored', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    embedded.length = 0

    expect(await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')).toBe('embedded')

    expect(embedded).toEqual([])
    expect(rows(db)).toHaveLength(2)
  })

  it.skipIf(!vec0Working())('embeds everything again when the stored stamp is another embedding stack', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    embedded.length = 0
    db.prepare('UPDATE embedding_provenance SET provenance = ? WHERE id = 1').run('other-model@0000000000/@xenova/transformers@9.9.9')

    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')

    expect(embedded).toEqual([T(1), T(2)])
  })

  it.skipIf(!vec0Working())('embeds everything again after a chunker-only reset rewrote the stamp but kept the older vectors serving', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    embedded.length = 0
    db.prepare('UPDATE embedding_provenance SET provenance = ? WHERE id = 1').run(embeddingProvenance().replace(/\/embed-[0-9a-f]{16}/, '/embed-0000000000000000'))
    ensureEmbeddingProvenance(db)
    expect(db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get()).toBe(embeddingProvenance())
    expect(db.prepare('SELECT COUNT(*) FROM chunk_vectors').pluck().get()).toBe(2)

    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')

    expect(embedded).toEqual([T(1), T(2)])
  })

  it.skipIf(!vec0Working())('embeds a text again when its stored vector holds a NaN', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    embedded.length = 0
    const poisoned = new Float32Array(DEFAULT_DIM).fill(0.5)
    poisoned[3] = Number.NaN
    const id = db.prepare('SELECT id FROM chunks WHERE text = ?').pluck().get(T(1)) as number
    db.prepare('DELETE FROM chunk_vectors WHERE rowid = ?').run(BigInt(id))
    db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)').run(BigInt(id), Buffer.from(poisoned.buffer))

    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')

    expect(embedded).toEqual([T(1)])
    for (const r of rows(db)) expect(asFloats(r.embedding)).toEqual(expectedBytes(r.text))
  })

  it.skipIf(!vec0Working())('gives two chunks with equal text a row each', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(1)), chunk(7, 9, T(2))], 'sha-1')
    embedded.length = 0

    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(1)), chunk(7, 9, T(5))], 'sha-1')

    expect(embedded).toEqual([T(5)])
    const stored = rows(db)
    expect(stored.map((r) => r.text)).toEqual([T(1), T(1), T(5)])
    for (const r of stored) expect(asFloats(r.embedding)).toEqual(expectedBytes(r.text))
  })

  const chunkIds = (db: ReturnType<typeof getDb>): number[] => db.prepare('SELECT id FROM chunks WHERE file_path = ? ORDER BY start_line, id').pluck().all(FILE) as number[]
  const vectorIds = (db: ReturnType<typeof getDb>): number[] => (db.prepare('SELECT rowid FROM chunk_vectors ORDER BY rowid').pluck().all() as Array<number | bigint>).map(Number)

  it.skipIf(!vec0Working())('keeps the chunk row and vector row of every unchanged text across an edit of one chunk', async () => {
    const db = setup()
    const before = [chunk(1, 3, T(1)), chunk(4, 6, T(2)), chunk(7, 9, T(3)), chunk(10, 12, T(4))]
    await upsertChunks(db, before, 'sha-1')
    const idsBefore = chunkIds(db)

    await upsertChunks(db, [before[0]!, before[1]!, chunk(7, 9, T(33)), before[3]!], 'sha-1')

    const idsAfter = chunkIds(db)
    expect(idsAfter.filter((id) => idsBefore.includes(id))).toEqual([idsBefore[0], idsBefore[1], idsBefore[3]])
    expect(idsAfter).not.toContain(idsBefore[2])
    expect(vectorIds(db)).toEqual([...idsAfter].sort((a, b) => a - b))
  })

  it.skipIf(!vec0Working())('has a search result carry the new line numbers of a chunk that kept its vector row', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    const keptId = db.prepare('SELECT id FROM chunks WHERE text = ?').pluck().get(T(1)) as number

    await upsertChunks(db, [chunk(1, 2, T(9)), chunk(5, 7, T(1)), chunk(8, 10, T(2))], 'sha-1')

    expect(db.prepare('SELECT id FROM chunks WHERE text = ?').pluck().get(T(1))).toBe(keptId)
    const hits = await searchSemantic(db, T(1), 5, undefined, 1e9)
    const hit = hits.find((h) => h.text === T(1))
    expect([hit?.startLine, hit?.endLine, hit?.filePath]).toEqual([5, 7, FILE])
  })

  it.skipIf(!vec0Working())('keeps both rows of a text held twice when the file only moves', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(1))], 'sha-1')
    const idsBefore = chunkIds(db)

    await upsertChunks(db, [chunk(2, 4, T(1)), chunk(5, 7, T(1))], 'sha-1')

    expect(chunkIds(db)).toEqual(idsBefore)
    expect(vectorIds(db)).toEqual([...idsBefore].sort((a, b) => a - b))
    expect(rows(db).map((r) => [r.start_line, r.end_line])).toEqual([[2, 4], [5, 7]])
  })

  it.skipIf(!vec0Working())('replaces the row whose stored vector is not finite and keeps the sound one', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    const [poisonedId, soundId] = chunkIds(db) as [number, number]
    const poisoned = new Float32Array(DEFAULT_DIM).fill(0.5)
    poisoned[3] = Number.POSITIVE_INFINITY
    db.prepare('DELETE FROM chunk_vectors WHERE rowid = ?').run(BigInt(poisonedId))
    db.prepare('INSERT INTO chunk_vectors (rowid, embedding) VALUES (?, ?)').run(BigInt(poisonedId), Buffer.from(poisoned.buffer))

    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')

    const idsAfter = chunkIds(db)
    expect(idsAfter).toHaveLength(2)
    expect(idsAfter).toContain(soundId)
    expect(idsAfter).not.toContain(poisonedId)
    for (const r of rows(db)) expect(asFloats(r.embedding)).toEqual(expectedBytes(r.text))
    expect(vectorIds(db)).toEqual([...idsAfter].sort((a, b) => a - b))
  })

  it.skipIf(!vec0Working())('leaves the old rows when an embed fails', async () => {
    const db = setup()
    await upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(2))], 'sha-1')
    const old = rows(db)
    failOn = T(7)

    await expect(upsertChunks(db, [chunk(1, 3, T(1)), chunk(4, 6, T(7))], 'sha-1')).rejects.toThrow('model refused')

    expect(rows(db)).toEqual(old)
  })
})
