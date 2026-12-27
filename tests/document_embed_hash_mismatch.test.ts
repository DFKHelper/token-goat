/** A document whose bytes on disk no longer match the hash the caller queued it under is left for its own pass; stamping it would record the new text under the old hash. HAND-DERIVED: the zip is built from the format's structure here, and the hashes are taken with the indexer's own fingerprint function over the bytes written. */
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, setPipelineFnForTesting } from '../src/embeddings.js'
import { fingerprintContent } from '../src/fingerprint.js'
import { resolveIndexPath } from '../src/paths.js'
import { indexFileEmbeddings } from '../src/parser.js'

let root: string
let dbPath: string
let prevEnv: string | undefined

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'tg-dochash-'))
  dbPath = path.join(root, 'probe.db')
  prevEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting((async () => async () => ({ data: new Float32Array(DEFAULT_DIM) })) as never)
})

afterEach(() => {
  setPipelineFnForTesting(null)
  if (prevEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEnv
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

async function stampFor(queuedSha: (onDisk: string) => string): Promise<string | null> {
  const bytes = zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/other.xml': strToU8('<x/>') })
  const file = resolveIndexPath(path.join(root, 'doc.docx'))
  fs.writeFileSync(file, bytes)
  const sha = queuedSha(fingerprintContent(fs.readFileSync(file)))
  getDb(dbPath).prepare('INSERT OR REPLACE INTO files(path, sha, mtime, language) VALUES (?, ?, ?, ?)').run(file, sha, 0, 'unknown')
  await indexFileEmbeddings(file, dbPath, sha)
  const row = getDb(dbPath).prepare('SELECT embed_sha FROM files WHERE path = ?').get(file) as { embed_sha: string | null } | undefined
  return row?.embed_sha ?? null
}

describe('a document queued under a hash its bytes no longer have', () => {
  it('is left unstamped when the hash on disk differs from the queued one', async () => {
    expect(await stampFor(() => 'c0ffee00c0ffee00')).toBeNull()
  })

  it('is stamped with the queued hash when the bytes still match it', async () => {
    let queued = ''
    const stamp = await stampFor((onDisk) => (queued = onDisk))
    expect(stamp).toBe(queued)
  })
})
