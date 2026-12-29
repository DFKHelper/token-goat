/** The three callers that hand the vector-extension state to the embedding preflight each show its notice in their own output. Provenance: HAND-DERIVED from the callers' source (src/read_semantic.ts, src/mcp_server.ts index_status, src/search/parallel_search.ts); the notice text is the preflight summary in src/embed_model.ts. The extension state is stubbed at chunkVectorsTableExists, the one function all three callers ask. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ChunkVectors from '../src/chunk_vectors.js'
import { createMcpServer } from '../src/mcp_server.js'
import { runSemantic } from '../src/read_semantic.js'
import { runSkeleton } from '../src/read_outline.js'
import { clearModuleCaches } from '../src/reset.js'
import { executeParallelSearch } from '../src/search/parallel_search.js'
import { ALL_MCP_TOOLS_ENV } from './helpers/mcp_all_tools.js'
import { neutralizeMcpHarnessSignals } from './helpers/mcp_test_harness.js'

const vec = { loads: true }
vi.mock('../src/chunk_vectors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ChunkVectors>()),
  chunkVectorsTableExists: (db: Parameters<typeof ChunkVectors.chunkVectorsTableExists>[0]) => (vec.loads ? true : (void db, false)),
}))

const NOTICE = 'sqlite-vec'
let project: string
let prevEmbed: string | undefined
let prevTools: string | undefined

beforeEach(() => {
  neutralizeMcpHarnessSignals()
  prevEmbed = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  prevTools = process.env['TOKEN_GOAT_MCP_TOOLS']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  process.env['TOKEN_GOAT_MCP_TOOLS'] = ALL_MCP_TOOLS_ENV
  vec.loads = true
  clearModuleCaches()
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vec-callers-'))
  const fixture = path.join(project, 'fixture.ts')
  fs.writeFileSync(fixture, 'export function quillwortNeedle(): number {\n  return 1\n}\n')
  runSkeleton({ file: fixture, forceRefresh: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  if (prevEmbed === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbed
  if (prevTools === undefined) delete process.env['TOKEN_GOAT_MCP_TOOLS']
  else process.env['TOKEN_GOAT_MCP_TOOLS'] = prevTools
  clearModuleCaches()
  fs.rmSync(project, { recursive: true, force: true })
})

async function semanticOutput(): Promise<string> {
  const warned: string[] = []
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warned.push(args.join(' ')))
  const { text } = await runSemantic('quillwortNeedle', { projectRoot: project, preflight: true })
  return [...warned, text].join('\n')
}

async function indexStatusSummary(): Promise<string> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const server = await createMcpServer()
  const client = new Client({ name: 'vec-callers-test', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  try {
    const res = await client.callTool({ name: 'index_status', arguments: { projectRoot: project } })
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { embeddingPreflight: string; embeddingPreflightSummary: string }
    return `${body.embeddingPreflight} ${body.embeddingPreflightSummary}`
  } finally {
    await client.close()
    await server.close()
  }
}

async function parallelSearchReasons(): Promise<string> {
  const summary = await executeParallelSearch({ query: 'quillwortNeedle', channels: ['semantic'], projectRoot: project })
  return (summary.degradedChannels ?? []).map((c) => c.reason).join('\n')
}

describe('a missing sqlite-vec extension reaches each caller of the embedding preflight', () => {
  it('semantic prints the notice when the extension does not load, and not when it does', async () => {
    vec.loads = false
    expect(await semanticOutput()).toContain(NOTICE)
    vec.loads = true
    expect(await semanticOutput()).not.toContain(NOTICE)
  })

  it('the MCP index_status tool reports missing_vector_extension when the extension does not load, and not when it does', async () => {
    vec.loads = false
    const missing = await indexStatusSummary()
    expect(missing).toContain('missing_vector_extension')
    expect(missing).toContain(NOTICE)
    vec.loads = true
    expect(await indexStatusSummary()).not.toContain('missing_vector_extension')
  })

  it('parallel search names the notice in its degraded semantic channel when the extension does not load, and not when it does', async () => {
    vec.loads = false
    expect(await parallelSearchReasons()).toContain(NOTICE)
    vec.loads = true
    expect(await parallelSearchReasons()).not.toContain(NOTICE)
  })
})
