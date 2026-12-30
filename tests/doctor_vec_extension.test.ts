/** doctor and semantic say so when the sqlite-vec extension does not load. Provenance: HAND-DERIVED. Platform names are Node's process.platform and process.arch values; the supported builds are the five sqlite-vec platform packages in package-lock.json (FORMAT-DERIVED: sqlite-vec-darwin-arm64, darwin-x64, linux-arm64, linux-x64, windows-x64). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChunkVectors from '../src/chunk_vectors.js'
import { checkEmbeddingCoverage, unembeddedReasons } from '../src/cli_doctor_index.js'
import { getDb } from '../src/db.js'
import { checkEmbeddingPreflight } from '../src/embed_model.js'
import { unavailableEmbedSha } from '../src/parser.js'
import { clearModuleCaches } from '../src/reset.js'

const vec = { loads: true }
vi.mock('../src/chunk_vectors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChunkVectors>()),
  chunkVectorsTableExists: (db: Parameters<typeof ChunkVectors.chunkVectorsTableExists>[0]) => (vec.loads ? true : (void db, false)),
}))

const REINSTALL = 'npm install -g token-goat@latest --include=optional'
let tmp: string
let prevEmbed: string | undefined

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vec-ext-'))
  prevEmbed = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  vec.loads = true
  clearModuleCaches()
})
afterEach(() => {
  if (prevEmbed === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbed
  clearModuleCaches()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function seed(files: number, withChunks: number): string {
  const dbPath = path.join(tmp, 'global.db')
  const db = getDb(dbPath)
  for (let i = 0; i < files; i++) db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(`src/f${i}.ts`, 'sha', 1, 'typescript', 1)
  for (let i = 0; i < withChunks; i++) db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, ?, ?, ?, ?)').run(`src/f${i}.ts`, 1, 2, 'body', 'symbol')
  return dbPath
}

describe('checkEmbeddingCoverage when sqlite-vec does not load', () => {
  it('warns, names sqlite-vec and prints the reinstall command on a full index', () => {
    const dbPath = seed(10, 10)
    vec.loads = false
    const result = checkEmbeddingCoverage(dbPath, undefined, { platform: 'linux', arch: 'x64' })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('sqlite-vec')
    expect(result.message).toContain(REINSTALL)
  })

  it('warns the same way on an empty index', () => {
    const dbPath = seed(0, 0)
    vec.loads = false
    const result = checkEmbeddingCoverage(dbPath, undefined, { platform: 'darwin', arch: 'arm64' })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('sqlite-vec')
    expect(result.message).toContain(REINSTALL)
  })

  it('changes nothing when the extension loads', () => {
    const dbPath = seed(10, 8)
    const result = checkEmbeddingCoverage(dbPath, undefined, { platform: 'linux', arch: 'x64' })
    expect(result.status).toBe('ok')
    expect(result.message).toBe('8 of 10 indexed files (80%) have embeddings')
  })

  it('says semantic search is unavailable, with no reinstall command, where sqlite-vec has no build', () => {
    const dbPath = seed(10, 10)
    vec.loads = false
    const result = checkEmbeddingCoverage(dbPath, undefined, { platform: 'win32', arch: 'arm64' })
    expect(result.status).toBe('ok')
    expect(result.message).toContain('win32-arm64')
    expect(result.message).toContain('unavailable')
    expect(result.message).not.toContain(REINSTALL)
  })
})

describe('unembeddedReasons with the real vector state', () => {
  it('does not count a file stamped unavailable as owed when the dependency is unavailable, and does when it is available', () => {
    const dbPath = path.join(tmp, 'global.db')
    const db = getDb(dbPath)
    db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at, embed_sha) VALUES (?, ?, ?, ?, ?, ?)').run('src/a.ts', 'sha', 1, 'typescript', 1, unavailableEmbedSha('sha'))
    expect(unembeddedReasons(dbPath, undefined, 500, 0, false).owed).toBe(0)
    expect(unembeddedReasons(dbPath, undefined, 500, 0, true).owed).toBe(1)
  })
})

describe('checkEmbeddingPreflight when sqlite-vec does not load', () => {
  it('reports missing_vector_extension and says it fell back to keyword matches', async () => {
    const result = await checkEmbeddingPreflight({ vectorsLoaded: false, vectorTarget: { platform: 'linux', arch: 'x64' } })
    expect(result.status).toBe('missing_vector_extension')
    expect(result.available).toBe(false)
    expect(result.summary).toContain('keyword')
    expect(result.summary).toContain('sqlite-vec')
    expect(result.actionRequired).toContain(REINSTALL)
  })

  it('gives no reinstall command where sqlite-vec has no build', async () => {
    const result = await checkEmbeddingPreflight({ vectorsLoaded: false, vectorTarget: { platform: 'win32', arch: 'arm64' } })
    expect(result.status).toBe('missing_vector_extension')
    expect(result.summary).toContain('win32-arm64')
    expect(result.actionRequired).toBeUndefined()
  })

  it('does not change a loading extension or an unknown state', async () => {
    const loads = await checkEmbeddingPreflight({ vectorsLoaded: true })
    const unknown = await checkEmbeddingPreflight()
    expect(loads.status).toBe(unknown.status)
    expect(loads.status).not.toBe('missing_vector_extension')
  })
})
