// `index --defer-embed` on a real project: real dirty queue and worker drain; only the spawn and the model are faked.

// Provenance: HAND-DERIVED. The expected state is computed from the files this test writes, not read off the output.

import fs from 'node:fs'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { closeAllDbs } from '../src/db.js'
import { globalDbPath, dataDir } from '../src/constants.js'
import { DEFAULT_DIM, setPipelineFnForTesting } from '../src/embeddings.js'
import { clearDirtyQueue, getDirtyPaths } from '../src/hooks_index.js'
import { getFileEntry, querySymbols } from '../src/index_reader.js'
import { normalizePath } from '../src/paths.js'
import { canonicalize } from '../src/project.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { indexableDir } from './helpers/temp-config.js'

const { ensureWorkerAlive } = vi.hoisted(() => ({ ensureWorkerAlive: vi.fn(() => true) }))

vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ensureWorkerAlive }
})

const SOURCE_FILES = ['deferredA.ts', 'deferredB.ts', 'deferredC.ts']
// The package.json marker is indexed and embedded with the sources.
const INDEXED = [...SOURCE_FILES, 'package.json']
const SYMBOLS = SOURCE_FILES.map((_, i) => `deferredHandler${i}`)
let tmp = ''
let prevEmbeddingsEnv: string | undefined

beforeAll(() => {
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  invalidateConfigCache()
})

afterAll(() => {
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  invalidateConfigCache()
})

function freshProject(): string {
  const dir = canonicalize(fs.realpathSync.native(indexableDir()))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"defer-embed-fixture"}\n')
  SOURCE_FILES.forEach((name, i) => {
    fs.writeFileSync(path.join(dir, name), `export function ${SYMBOLS[i]}(n: number): number {\n  return n + ${i}\n}\n`)
  })
  return dir
}

async function quietIndex(opts: { deferEmbed?: boolean; embedBudgetMs?: number }): Promise<void> {
  const { cmdIndex } = await import('../src/cli.js')
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    await cmdIndex(tmp, { walk: true, ...opts })
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
}

beforeEach(() => {
  ensureWorkerAlive.mockClear()
  clearDirtyQueue()
  // A fake pipeline stands in for the model: real vectors of the right width, no download.
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
  tmp = freshProject()
})

afterEach(() => {
  clearDirtyQueue()
  setPipelineFnForTesting(null)
  closeAllDbs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('index --defer-embed reaches the background worker', () => {
  it('writes the symbols, queues every file, and the worker drain embeds them', async () => {
    const dbPath = globalDbPath()
    const absFiles = INDEXED.map((name) => path.join(tmp, name))

    await quietIndex({ deferEmbed: true, embedBudgetMs: 0 })

    // The symbols are written and nothing was embedded in the foreground.
    for (const symbol of SYMBOLS) expect(querySymbols({ name: symbol, limit: 10 }, dbPath)).toHaveLength(1)
    for (const file of absFiles) expect(getFileEntry(normalizePath(file), dbPath)?.embedSha).toBeFalsy()

    // The dirty queue names each file, and a worker was asked to run.
    expect(getDirtyPaths().map((p) => path.basename(p)).sort()).toEqual([...INDEXED].sort())
    expect(ensureWorkerAlive).toHaveBeenCalled()

    // The worker's real drain, with its default index callback, embeds every queued file.
    expect(drainOnce(dataDir())).toBe(INDEXED.length)
    await pendingEmbeddings()
    for (const file of absFiles) expect(getFileEntry(normalizePath(file), dbPath)?.embedSha).toBeTruthy()
    expect(getDirtyPaths()).toEqual([])
  })
})
