// HAND-DERIVED: both PDFs come from tests/helpers/pdf-bomb.ts (its own provenance line covers the layout); they differ only in characters per text operator, so their bytes, and the sha taken of them, differ.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let rewriteDuringExtraction: (() => void) | null = null
vi.mock('../src/doc_embed_extract.js', async (importOriginal) => {
  const real = await importOriginal<typeof DocExtractModule>()
  return {
    ...real,
    extractEmbeddableDocumentText: async (p: string) => {
      const text = await real.extractEmbeddableDocumentText(p)
      rewriteDuringExtraction?.()
      return text
    },
  }
})

import type * as DocExtractModule from '../src/doc_embed_extract.js'
import { DEFAULT_DIM, setPipelineFnForTesting } from '../src/embeddings.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { getFileEntry } from '../src/index_reader.js'
import { indexFileEmbeddings } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { pdfBomb } from './helpers/pdf-bomb.js'

let DIR: string
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doc-rewrite-'))
  fs.mkdirSync(path.join(DIR, 'queue'), { recursive: true })
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
})

afterEach(() => {
  rewriteDuringExtraction = null
  setPipelineFnForTesting(null)
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
  fs.rmSync(DIR, { recursive: true, force: true })
})

describe('a document rewritten after it was indexed', () => {
  it('is not embedded or stamped under the sha of the bytes it no longer holds', async () => {
    const dbPath = path.join(DIR, 'global.db')
    const doc = normalizePath(path.join(DIR, 'moved-on.pdf'))
    fs.writeFileSync(doc, pdfBomb({ ops: 3, charsPerOp: 40 }))
    fs.writeFileSync(path.join(DIR, 'queue', 'dirty.txt'), `${doc}\n`)
    drainOnce(DIR)
    await pendingEmbeddings()
    const indexedSha = getFileEntry(doc, dbPath)?.sha ?? ''
    expect(indexedSha).not.toBe('')

    // Back to "indexed, not embedded", then the file changes on disk while the embed pass extracts it.
    const db = getDb(dbPath)
    db.prepare('DELETE FROM chunks WHERE file_path = ?').run(doc)
    db.prepare('UPDATE files SET embed_sha = NULL WHERE path = ?').run(doc)
    rewriteDuringExtraction = () => fs.writeFileSync(doc, pdfBomb({ ops: 3, charsPerOp: 41 }))

    await indexFileEmbeddings(doc, dbPath, indexedSha)

    expect(getFileEntry(doc, dbPath)?.embedSha ?? '').toBe('')
    expect((db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE file_path = ?').get(doc) as { n: number }).n).toBe(0)
  })
})
