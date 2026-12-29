/** A build that is not the stamp authority must not embed with its own chunk boundaries into a database whose stamp names another chunking digest: it would write vectors cut the old way and stamp the plain sha, so the newer build, which cleared that sha to have the file re-embedded, would trust them for good. Driven on the real default wiring (the worker's drainOnce with no injected callback), with only the embedding backend stubbed, as tests/embeddings_chunker_change_keeps_vectors.test.ts does. */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, embeddingProvenance, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { normalizePath } from '../src/paths.js'
import { claimStampAuthority } from '../src/stamp_authority.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'

// PROVENANCE: HAND-DERIVED. Forty one-line exported functions give several chunks. The other digest is the running stack's own stamp with only its `/embed-` suffix swapped, the state a build with a different chunker leaves; the authority row is written through the real claim function for a build far newer than this one.
const SOURCE = Array.from({ length: 40 }, (_, i) => `export function olderBuildFn${i}(): number { return ${i} }`).join('\n') + '\n'
const OTHER_DIGEST = (): string => embeddingProvenance().replace(/\/embed-[0-9a-f]{16}/, '/embed-0000000000000000')

function classifyVec0(): 'working' | 'broken' | 'absent' {
  const req = createRequire(import.meta.url)
  try {
    req.resolve('sqlite-vec')
  } catch {
    return 'absent'
  }
  try {
    const sqliteVec = req('sqlite-vec') as { load: (db: unknown) => void }
    const probe = new Database(':memory:')
    sqliteVec.load(probe)
    probe.prepare('SELECT vec_version()').get()
    probe.close()
    return 'working'
  } catch {
    return 'broken'
  }
}

const canExerciseRealEmbed = classifyVec0() === 'working' && isAvailable()

let TMP: string
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-older-build-'))
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
})

afterEach(() => {
  setPipelineFnForTesting(null)
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function indexOnDatabaseStampedWithOtherChunking(newerBuildOwnsStamps: boolean): Promise<{ chunks: number; vectors: number; embedSha: string | null; sha: string; provenance: string }> {
  const dbPath = path.join(TMP, 'global.db')
  const src = normalizePath(path.join(TMP, 'older_build.ts'))
  fs.writeFileSync(src, SOURCE, 'utf8')
  for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: TMP, encoding: 'utf-8' })
  const db = getDb(dbPath)
  db.prepare('INSERT INTO embedding_provenance (id, provenance) VALUES (1, ?)').run(OTHER_DIGEST())
  if (newerBuildOwnsStamps) expect(claimStampAuthority(db, { version: '999.0.0', fingerprint: 'newer/newer' })).toBe(true)
  closeAllDbs()
  fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${src}\n`)
  expect(drainOnce(TMP)).toBe(1)
  await pendingEmbeddings()
  const after = getDb(dbPath)
  const count = (table: string): number => after.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  return {
    chunks: count('chunks'),
    vectors: count('chunk_vectors'),
    embedSha: after.prepare('SELECT embed_sha FROM files').pluck().get() as string | null,
    sha: after.prepare('SELECT sha FROM files').pluck().get() as string,
    provenance: after.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get() as string,
  }
}

describe('embedding into a database stamped with another chunking digest', () => {
  it.skipIf(!canExerciseRealEmbed)('a build that is not the stamp authority writes no vectors and leaves embed_sha empty', async () => {
    const r = await indexOnDatabaseStampedWithOtherChunking(true)
    expect(r.chunks, 'the older build wrote chunks cut at its own boundaries').toBe(0)
    expect(r.vectors).toBe(0)
    expect(r.embedSha, 'the older build marked the file embedded').toBeNull()
    expect(r.provenance, 'the older build rewrote the newer build\'s stamp').toBe(OTHER_DIGEST())
  })

  it.skipIf(!canExerciseRealEmbed)('the build that owns the stamps still embeds, stamps the file and restamps the database', async () => {
    const r = await indexOnDatabaseStampedWithOtherChunking(false)
    expect(r.chunks).toBeGreaterThan(1)
    expect(r.vectors).toBe(r.chunks)
    expect(r.embedSha).toBe(r.sha)
    expect(r.provenance).toBe(embeddingProvenance())
  })
})
