/** A build that does not own the stamps can never pay an embedding debt in a database another build cut differently, so it must neither queue those files nor run the model on them. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { cmdIndex } from '../src/cli.js'
import { DEFAULT_DIM, embeddingProvenance, indexFile, isAvailable, setPipelineFnForTesting, upsertChunks } from '../src/embeddings.js'
import { normalizePath } from '../src/paths.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { reconcileProject } from '../src/reconcile.js'
import { claimStampAuthority } from '../src/stamp_authority.js'
import { drainOnce, pendingEmbeddings, requeueStaleEmbeddings } from '../src/worker.js'
import { gitInitInto } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

// PROVENANCE: HAND-DERIVED. Forty one-line exported functions give several chunks. The other digest is the running stack's own stamp with only its `/embed-` suffix swapped, the state a build with a different chunker leaves; the authority row is written through claimStampAuthority with a version no build has. Only the model is stubbed (setPipelineFnForTesting), and it counts its loads and calls.
const SOURCE = Array.from({ length: 40 }, (_, i) => `export function refusedFn${i}(): number { return ${i} }`).join('\n') + '\n'
const OTHER_DIGEST = (): string => embeddingProvenance().replace(/\/embed-[0-9a-f]{16}/, '/embed-0000000000000000')

let TMP: string
let modelUses = 0
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refused-chunks-'))
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  modelUses = 0
  setPipelineFnForTesting(
    (async () => {
      modelUses++
      return async (text: string) => {
        modelUses++
        return { data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) }
      }
    }) as never,
  )
})

afterEach(() => {
  setPipelineFnForTesting(null)
  vi.unstubAllEnvs()
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** A project whose one file is indexed and embedded by this build, then left owing its embedding under a stamp naming another chunking digest, with or without a newer build owning the stamps. */
async function projectOwingItsEmbedding(newerBuildOwnsStamps: boolean): Promise<{ dir: string; file: string; dbPath: string }> {
  const dbPath = path.join(TMP, 'global.db')
  const dir = indexableDir()
  gitInitInto(dir)
  const file = normalizePath(path.join(dir, 'refused.ts'))
  fs.writeFileSync(file, SOURCE)
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'add', '-A'], { cwd: dir, stdio: 'ignore' })
  recordIndexedRoot(dir, dbPath)
  reconcileProject({ cwd: dir, dbPath, queueDir: TMP })
  while (drainOnce(TMP) > 0) await pendingEmbeddings()
  await pendingEmbeddings()
  const db = getDb(dbPath)
  expect(db.prepare('SELECT COUNT(*) FROM chunks').pluck().get() as number, 'the calibration drain embedded nothing').toBeGreaterThan(1)
  db.prepare('UPDATE embedding_provenance SET provenance = ? WHERE id = 1').run(OTHER_DIGEST())
  db.prepare('UPDATE files SET embed_sha = NULL').run()
  if (newerBuildOwnsStamps) expect(claimStampAuthority(db, { version: '999.0.0', fingerprint: 'newer/newer' })).toBe(true)
  closeAllDbs()
  return { dir, file, dbPath }
}

/** One idle round of everything that can hand this file to the model: the sweep, the drain and the backlog walk. */
async function oneRound(dir: string, dbPath: string): Promise<{ queued: number }> {
  const swept = reconcileProject({ cwd: dir, dbPath, queueDir: TMP })
  let queued = swept.enqueued
  requeueStaleEmbeddings(TMP, '')
  while (drainOnce(TMP) > 0) {
    queued++
    await pendingEmbeddings()
  }
  await pendingEmbeddings()
  return { queued }
}

describe('a build that does not own the stamps spends no model time on files it cannot embed', () => {
  it.skipIf(!isAvailable())('two rounds of sweep, backlog walk and drain queue nothing and run the model never', async () => {
    const { dir, dbPath } = await projectOwingItsEmbedding(true)
    modelUses = 0
    for (let round = 1; round <= 2; round++) {
      const { queued } = await oneRound(dir, dbPath)
      expect(modelUses, `round ${round} ran the model on a file the build cannot embed`).toBe(0)
      expect(queued, `round ${round} queued a file whose only debt is an embedding`).toBe(0)
    }
    const db = getDb(dbPath)
    expect(db.prepare('SELECT embed_sha FROM files').pluck().get(), 'the file was stamped embedded').toBeNull()
    expect(db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get(), 'the newer build\'s stamp was rewritten').toBe(OTHER_DIGEST())
  })

  it.skipIf(!isAvailable())('a file whose text changed is still queued and reindexed, and still costs no model time', async () => {
    const { dir, file, dbPath } = await projectOwingItsEmbedding(true)
    modelUses = 0
    fs.writeFileSync(file, `${SOURCE}export function refusedAdded(): number { return 1 }\n`)
    const swept = reconcileProject({ cwd: dir, dbPath, queueDir: TMP })
    expect(swept.changed.map(normalizePath)).toContain(file)
    while (drainOnce(TMP) > 0) await pendingEmbeddings()
    await pendingEmbeddings()
    const db = getDb(dbPath)
    expect(db.prepare("SELECT COUNT(*) FROM symbols WHERE name = 'refusedAdded'").pluck().get(), 'the changed file was not reindexed').toBe(1)
    expect(modelUses).toBe(0)
  })

  it.skipIf(!isAvailable())('indexFile and upsertChunks answer stale before any text is cut or the model loads', async () => {
    const { dbPath } = await projectOwingItsEmbedding(true)
    modelUses = 0
    const db = getDb(dbPath)
    expect(await indexFile(db, '/x/refused.ts', SOURCE)).toBe('stale')
    expect(await upsertChunks(db, [{ filePath: '/x/refused.ts', startLine: 1, endLine: 1, text: 'export const a = 1', kind: 'code' }])).toBe('stale')
    expect(modelUses).toBe(0)
  })

  it.skipIf(!isAvailable())('index --embed says a newer build owns the embeddings and runs no model', async () => {
    const { dir, dbPath } = await projectOwingItsEmbedding(true)
    modelUses = 0
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as never)
    await cmdIndex(dir, { walk: true, dbPath, embed: true })
    vi.restoreAllMocks()
    expect(written.filter((line) => line.includes('a newer build of token-goat owns the embeddings')), 'index did not say who owns the embeddings').toHaveLength(1)
    expect(modelUses).toBe(0)
    expect(getDb(dbPath).prepare('SELECT embed_sha FROM files').pluck().get()).toBeNull()
  })

  it.skipIf(!isAvailable())('index --embed by the build that owns the stamps embeds and says nothing about another build', async () => {
    const { dir, dbPath } = await projectOwingItsEmbedding(false)
    modelUses = 0
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as never)
    await cmdIndex(dir, { walk: true, dbPath, embed: true })
    vi.restoreAllMocks()
    expect(written.filter((line) => line.includes('owns the embeddings'))).toHaveLength(0)
    expect(modelUses).toBeGreaterThan(0)
    expect(getDb(dbPath).prepare('SELECT embed_sha = sha FROM files').pluck().get()).toBe(1)
  })

  it.skipIf(!isAvailable())('the build that owns the stamps still embeds every file it owes', async () => {
    const { dir, dbPath } = await projectOwingItsEmbedding(false)
    modelUses = 0
    const { queued } = await oneRound(dir, dbPath)
    expect(queued, 'the owner did not queue its owed file').toBeGreaterThan(0)
    expect(modelUses).toBeGreaterThan(0)
    const db = getDb(dbPath)
    expect(db.prepare('SELECT embed_sha = sha FROM files').pluck().get(), 'the owed file was not embedded').toBe(1)
    expect(db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get()).toBe(embeddingProvenance())
  })
})
