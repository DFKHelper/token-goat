/** Regression: the document branch ran before the secret gate, so a secret-named PDF was embedded. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DocEmbedExtract from '../src/doc_embed_extract.js'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, setPipelineFnForTesting } from '../src/embeddings.js'
import { fingerprintContent } from '../src/fingerprint.js'
import { indexFileEmbeddings } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

const extractStub = vi.hoisted(() => vi.fn<(filePath: string) => Promise<string | null>>())

vi.mock('../src/doc_embed_extract.js', async (importOriginal) => ({
  // Only the extractor is stubbed; the predicates the gate consults are the shipping ones.
  ...(await importOriginal<typeof DocEmbedExtract>()),
  extractEmbeddableDocumentText: extractStub,
}))

// HAND-DERIVED: long enough to span several chunker windows, so a zero count is not a short-input artifact.
const DOCUMENT_TEXT = 'Quarterly figures and a short summary paragraph for the board. '.repeat(40)

let DIR: string
let DB: string
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-secret-doc-'))
  DB = path.join(DIR, 'index.db')
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  // The suite forces embeddings off (tests/setup/isolate-home.ts); the document branch is behind that.
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
  extractStub.mockResolvedValue(DOCUMENT_TEXT)
})

afterEach(() => {
  extractStub.mockReset()
  setPipelineFnForTesting(null)
  if (prevEmbeddingsEnv === undefined) {
    delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  } else {
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  }
  closeAllDbs()
  fs.rmSync(DIR, { recursive: true, force: true })
})

/** Chunk rows for the file named `name`, matched on its base name, whatever the directory spelling. */
function chunkRowsFor(name: string): number {
  const row = getDb(DB).prepare('SELECT count(*) AS n FROM chunks WHERE file_path LIKE ?').get(`%${name}`) as { n: number }
  return row.n
}

/** Write a `.pdf` plus the files row the parse side leaves, stamped with the real hash of its bytes: since cb0ac7154 indexFileEmbeddings returns on a document whose hash on disk differs from its queued sha. */
function parsedDocument(name: string): { file: string; sha: string } {
  const file = path.join(DIR, name)
  const bytes = Buffer.from('%PDF-1.4 stub')
  fs.writeFileSync(file, bytes)
  const sha = fingerprintContent(bytes)
  getDb(DB).prepare('INSERT INTO files (path, sha) VALUES (?, ?)').run(normalizePath(file), sha)
  return { file, sha }
}

describe('a document the secret-name rule matches gets no chunks', () => {
  // HAND-DERIVED: names read off the rule in src/secret_file_names.ts (credentials, .env. prefixes).
  it.each(['credentials.pdf', '.env.report.pdf'])('%s is never embedded', async (name) => {
    const { file, sha } = parsedDocument(name)
    await indexFileEmbeddings(file, DB, sha)
    expect(chunkRowsFor(name)).toBe(0)
  })

  it('an ordinary document with the same text still gets chunks', async () => {
    const { file, sha } = parsedDocument('quarterly-report.pdf')
    await indexFileEmbeddings(file, DB, sha)
    expect(chunkRowsFor('quarterly-report.pdf')).toBeGreaterThan(0)
  })
})
