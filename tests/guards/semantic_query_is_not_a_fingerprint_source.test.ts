import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, it, expect } from 'vitest'

import { embedGlobalSources } from '../../scripts/parser-fingerprint.mjs'
import { ROOT } from '../helpers/bundle.js'

const rel = (f: string): string => path.relative(ROOT, f).split(path.sep).join('/')

const QUERY_FILE = 'src/semantic_query.ts'

describe('the query side of semantic search is not an embedding decision source', () => {
  it('keeps src/semantic_query.ts out of the global embed fingerprint list', () => {
    const global = embedGlobalSources().map(rel)
    expect(global, `${QUERY_FILE} decides no chunk text or stored vector, so it must not move EMBED_FINGERPRINT; listing it would re-embed every file on each query-side edit`).not.toContain(QUERY_FILE)
  })

  it('writes neither the chunks nor the chunk_vectors table', () => {
    const text = fs.readFileSync(path.join(ROOT, QUERY_FILE), 'utf8')
    const writes = /\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["'`]?(chunks|chunk_vectors)\b/i
    const hit = text.match(writes)
    expect(hit, `${QUERY_FILE} writes a table that decides embeddings: ${hit?.[0] ?? ''}`).toBeNull()
  })
})
