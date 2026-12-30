/** `token-goat index` queues the files it parsed but left unembedded in batches while it walks, so a run stopped in the middle (Ctrl-C, a shell timeout) leaves the owed files on the dirty queue instead of losing the list it held in memory. Driven on the real cmdIndex and the real dirty queue; only the embedding backend is stubbed (setPipelineFnForTesting) and the queue append is wrapped to record what the walk had parsed when it ran and to end the run right after a chosen batch, which is how a stop looks from inside. Provenance: HAND-DERIVED, counts come from the fixture sizes below, not from the matcher. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdIndex } from '../src/cli.js'
import { invalidateConfigCache } from '../src/config.js'
import { dataDir, globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { dirtyQueueKey, dirtyQueuePathFor, readPendingDirtyPathsStrict } from '../src/dirty_queue.js'
import { DEFAULT_DIM, embeddingsDepsAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { getDb } from '../src/db.js'
import { getFileEntry } from '../src/index_reader.js'
import { resolveIndexPath } from '../src/paths.js'
import { indexableDir } from './helpers/temp-config.js'

const hooks = vi.hoisted(() => ({
  /** Called after each real queue append with the 1-based call number; may throw to end the run. */
  afterAppend: null as null | ((call: number, paths: string[]) => void),
  calls: 0,
  /** Call numbers whose append is not made and reports 0, as a failed write does. */
  failCalls: new Set<number>(),
  /** What each call was asked to queue. */
  asked: [] as string[][],
}))

vi.mock('../src/hooks_index.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown> & { enqueueDirtyPathsSafe: (paths: string[], opts?: { alreadyResolved?: boolean; dir?: string }) => number }>()
  return {
    ...real,
    enqueueDirtyPathsSafe: (paths: string[], opts?: { alreadyResolved?: boolean; dir?: string }): number => {
      hooks.calls += 1
      hooks.asked.push([...paths])
      if (hooks.failCalls.has(hooks.calls)) return 0
      const n = real.enqueueDirtyPathsSafe(paths, opts)
      hooks.afterAppend?.(hooks.calls, paths)
      return n
    },
  }
})

const SOURCE_FILES = 7
const NAMES = Array.from({ length: SOURCE_FILES }, (_, i) => `mod${i}.ts`)
const SAVED = ['TOKEN_GOAT_EMBEDDINGS_ENABLED', 'TOKEN_GOAT_OFFLINE'] as const
const prev: Partial<Record<(typeof SAVED)[number], string | undefined>> = {}

beforeEach(() => {
  hooks.calls = 0
  hooks.afterAppend = null
  hooks.failCalls = new Set()
  hooks.asked = []
  fs.rmSync(dirtyQueuePathFor(dataDir()), { force: true })
  for (const k of SAVED) {
    prev[k] = process.env[k]
    delete process.env[k]
  }
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  invalidateConfigCache()
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
})

afterEach(() => {
  setPipelineFnForTesting(null)
  for (const k of SAVED) {
    if (prev[k] === undefined) delete process.env[k]
    else process.env[k] = prev[k]
  }
  invalidateConfigCache()
  closeAllDbs()
})

function freshProject(): string {
  const dir = indexableDir()
  for (let i = 0; i < SOURCE_FILES; i += 1) fs.writeFileSync(path.join(dir, NAMES[i]!), `export function handler${i}(n: number): number {\n  return n + ${i}\n}\n`)
  for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: dir, encoding: 'utf-8' })
  return dir
}

async function runIndex(root: string, opts: { embedBudgetMs?: number; owedQueueBatch?: number }): Promise<void> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await cmdIndex(root, { walk: true, ...opts })
  } finally {
    out.mockRestore()
    err.mockRestore()
    warn.mockRestore()
    log.mockRestore()
  }
}

function queued(): string[] {
  return readPendingDirtyPathsStrict(dataDir())
}

function parsedCount(root: string): number {
  return NAMES.filter((n) => getFileEntry(resolveIndexPath(path.join(root, n)), globalDbPath()) !== null).length
}

describe('index queues the files it owes an embedding while it walks', () => {
  it('has the embedding dependencies this test needs', () => {
    expect(embeddingsDepsAvailable(getDb(globalDbPath()))).toBe(true)
  })

  it('leaves the first batch of owed files on the queue when the run ends right after it', async () => {
    const root = freshProject()
    hooks.afterAppend = (call) => {
      if (call === 1) throw new Error('stopped after the first batch')
    }
    await expect(runIndex(root, { embedBudgetMs: 0, owedQueueBatch: 2 })).rejects.toThrow('stopped after the first batch')
    const lines = queued()
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      const entry = getFileEntry(resolveIndexPath(line), globalDbPath())
      expect(entry).not.toBeNull()
      expect(entry?.embedSha).not.toBe(entry?.sha)
    }
    // The walk was cut short: the files after the batch were never parsed, so none of them is owed.
    expect(parsedCount(root)).toBeLessThan(SOURCE_FILES)
  })

  it('queues each owed file once over a whole run and writes no line when nothing is owed', async () => {
    const root = freshProject()
    await runIndex(root, { embedBudgetMs: 0, owedQueueBatch: 2 })
    // One file embeds inline (the first embed is not counted against the budget), the other six are owed.
    const keys = queued().map(dirtyQueueKey)
    expect(keys).toHaveLength(SOURCE_FILES - 1)
    expect(new Set(keys).size).toBe(keys.length)
    expect(hooks.calls).toBe(3)

    const second = freshProject()
    hooks.calls = 0
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'false'
    invalidateConfigCache()
    const before = queued().length
    await runIndex(second, { embedBudgetMs: 0, owedQueueBatch: 2 })
    expect(hooks.calls).toBe(0)
    expect(queued()).toHaveLength(before)
  })

  it('an ephemeral run puts none of its owed files on the real worker queue', async () => {
    const root = freshProject()
    const scratch = fs.mkdtempSync(path.join(path.dirname(root), 'eph-'))
    const before = queued().length
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await cmdIndex(root, { walk: true, embedBudgetMs: 0, owedQueueBatch: 2, ephemeral: true, dbPath: path.join(scratch, 'global.db') })
    } finally {
      out.mockRestore()
      err.mockRestore()
      log.mockRestore()
    }
    expect(queued()).toHaveLength(before)
    expect(hooks.calls).toBe(0)
  })

  it('keeps a batch whose write failed for the next try', async () => {
    const root = freshProject()
    hooks.failCalls = new Set([1])
    await runIndex(root, { embedBudgetMs: 0, owedQueueBatch: 2 })
    // The two files of the failed first batch are asked for again, so all six owed files reach the queue once.
    const keys = queued().map(dirtyQueueKey)
    expect(keys).toHaveLength(SOURCE_FILES - 1)
    expect(new Set(keys).size).toBe(keys.length)
    expect(hooks.asked[0]).toHaveLength(2)
    expect(hooks.asked[1]).toEqual(expect.arrayContaining(hooks.asked[0]!))
  })
})
