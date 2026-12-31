// An edit queued behind a backlog walk's leftovers takes the next free embed slot ahead of them. Provenance: HAND-DERIVED. The expected call order follows from the queue order and a cap of one, not from the matcher. Drives drainOnce on the real queue file and makeIndexer; only indexFileEmbeddings is spied, recording each call's path in call order and holding it until the test releases it.
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as ConfigModule from '../src/config.js'
import { loadConfig } from '../src/config.js'
import { appendDirtyQueuePaths } from '../src/dirty_queue.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { modelFilesPresent } from '../src/embed_model.js'
import { enqueueDirtyPathsSafe } from '../src/hooks_index.js'
import { getFileEntry } from '../src/index_reader.js'
import * as parserModule from '../src/parser.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { drainOnce, pendingEmbeddings, requeueStaleEmbeddings } from '../src/worker.js'

const canEmbed = isAvailable() && modelFilesPresent()

vi.mock('../src/config.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), loadConfig: vi.fn() }))

const REAL_CONFIG = await vi.importActual<typeof ConfigModule>('../src/config.js')

let TMP: string
let DB_PATH: string
let prevEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tg-embed-order-'))
  DB_PATH = path.join(TMP, 'global.db')
  prevEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  clearModuleCaches()
  vi.mocked(loadConfig).mockImplementation(() => {
    const cfg = REAL_CONFIG.loadConfig()
    return { ...cfg, worker: { ...cfg.worker, max_pool_workers: 1 } }
  })
})

afterEach(() => {
  setPipelineFnForTesting(null)
  vi.restoreAllMocks()
  vi.mocked(loadConfig).mockImplementation(REAL_CONFIG.loadConfig)
  if (prevEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEnv
  clearModuleCaches()
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

/** Modification times in seconds: the newer one stands for an edit made after the older ones were written. */
const OLD_TIME = 1_600_000_000
const NEW_TIME = 1_700_000_000

function files(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const p = normalizePath(path.join(TMP, `${prefix}${i}.ts`))
    fs.writeFileSync(p, `export function ${prefix}Fn${i}(): number {\n  return ${i}\n}\n`)
    return p
  })
}

/** Index `paths` through the real drain with embeds that finish at once, so each row is left with a NULL embed_sha. */
async function indexWithoutVectors(paths: string[]): Promise<void> {
  vi.spyOn(parserModule, 'indexFileEmbeddings').mockResolvedValue(undefined)
  appendDirtyQueuePaths(TMP, paths)
  expect(drainOnce(TMP)).toBe(paths.length)
  await pendingEmbeddings()
}

/** Hold each embed call until the test releases it; `started` records the paths in call order. */
function holdEmbeds(): { started: string[]; release: Array<() => void> } {
  const started: string[] = []
  const release: Array<() => void> = []
  vi.spyOn(parserModule, 'indexFileEmbeddings').mockImplementation((filePath) => {
    started.push(filePath)
    return new Promise<void>((resolve) => {
      release.push(resolve)
    })
  })
  return { started, release }
}

/** Release the calls one at a time, each once it has started, so the order of the rest is decided by the queue alone. */
async function releaseInOrder(release: Array<() => void>, count: number): Promise<void> {
  for (let next = 0; next < count; next += 1) {
    for (let spin = 0; release.length <= next && spin < 20; spin += 1) await Promise.resolve()
    release[next]?.()
  }
  await pendingEmbeddings()
}

it('embeds an edit queued behind five leftovers right after the one that is running', async () => {
  const leftovers = files('left', 5)
  const [edit] = files('edit', 1)
  await indexWithoutVectors(leftovers)
  expect(requeueStaleEmbeddings(TMP, '')).toBeNull()
  const { started, release } = holdEmbeds()
  appendDirtyQueuePaths(TMP, [edit!])
  drainOnce(TMP)
  await releaseInOrder(release, 6)
  expect(started).toEqual([leftovers[0], edit, leftovers[1], leftovers[2], leftovers[3], leftovers[4]])
})

it('keeps two edited files in the order they were queued', async () => {
  const [first, second] = files('pair', 2)
  fs.utimesSync(first!, OLD_TIME, OLD_TIME)
  fs.utimesSync(second!, OLD_TIME, OLD_TIME)
  const { started, release } = holdEmbeds()
  appendDirtyQueuePaths(TMP, [first!, second!])
  drainOnce(TMP)
  await releaseInOrder(release, 2)
  expect(started).toEqual([first, second])
})

it('keeps two leftover files in the order the walk queued them', async () => {
  const leftovers = files('walk', 3)
  await indexWithoutVectors(leftovers)
  expect(requeueStaleEmbeddings(TMP, '')).toBeNull()
  const { started, release } = holdEmbeds()
  drainOnce(TMP)
  await releaseInOrder(release, 3)
  expect(started).toEqual(leftovers)
})

it('counts a walk-queued file that was edited again as edited, ahead of the other leftovers', async () => {
  const leftovers = files('again', 5)
  await indexWithoutVectors(leftovers)
  expect(requeueStaleEmbeddings(TMP, '')).toBeNull()
  fs.writeFileSync(leftovers[3]!, 'export function againFnEdited(): number {\n  return 9\n}\n')
  appendDirtyQueuePaths(TMP, [leftovers[3]!])
  const { started, release } = holdEmbeds()
  drainOnce(TMP)
  await releaseInOrder(release, 5)
  expect(started).toEqual([leftovers[0], leftovers[3], leftovers[1], leftovers[2], leftovers[4]])
})

it('keeps two contents of one file in order: the later one waits for the earlier one to settle', async () => {
  const [target] = files('same', 1)
  const { started, release } = holdEmbeds()
  appendDirtyQueuePaths(TMP, [target!])
  drainOnce(TMP)
  fs.writeFileSync(target!, 'export function sameFnLater(): number {\n  return 2\n}\n')
  appendDirtyQueuePaths(TMP, [target!])
  drainOnce(TMP)
  expect(started).toHaveLength(1)
  release[0]!()
  for (let spin = 0; release.length < 2 && spin < 20; spin += 1) await Promise.resolve()
  expect(started).toHaveLength(2)
  release[1]!()
  await pendingEmbeddings()
})

it.skipIf(!canEmbed)('stores the embed_sha of an edit queued behind leftovers on the real default path', async () => {
  setPipelineFnForTesting((async () => async () => ({ data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => i / 1000) })) as never)
  const leftovers = files('real', 5)
  const [edit] = files('realedit', 1)
  await indexWithoutVectors(leftovers)
  expect(requeueStaleEmbeddings(TMP, '')).toBeNull()
  appendDirtyQueuePaths(TMP, [edit!])
  drainOnce(TMP)
  await pendingEmbeddings()
  expect(getFileEntry(resolveIndexPath(edit!), DB_PATH)?.embedSha ?? null, 'the edit was never embedded').not.toBeNull()
})

it('keeps two walk leftovers in the walk order when their times differ', async () => {
  const leftovers = files('walkt', 3)
  fs.utimesSync(leftovers[0]!, NEW_TIME, NEW_TIME)
  fs.utimesSync(leftovers[1]!, OLD_TIME, OLD_TIME)
  fs.utimesSync(leftovers[2]!, NEW_TIME - 100, NEW_TIME - 100)
  await indexWithoutVectors(leftovers)
  expect(requeueStaleEmbeddings(TMP, '')).toBeNull()
  const { started, release } = holdEmbeds()
  drainOnce(TMP)
  await releaseInOrder(release, 3)
  expect(started).toEqual(leftovers)
})

it('embeds a newer edit handed over by index ahead of older files handed over with it', async () => {
  const handed = files('handed', 6)
  for (const p of handed) fs.utimesSync(p, OLD_TIME, OLD_TIME)
  enqueueDirtyPathsSafe(handed, { alreadyResolved: true, dir: TMP })
  fs.writeFileSync(handed[3]!, 'export function handedFnEdited(): number {\n  return 9\n}\n')
  fs.utimesSync(handed[3]!, NEW_TIME, NEW_TIME)
  const { started, release } = holdEmbeds()
  drainOnce(TMP)
  await releaseInOrder(release, 6)
  expect(started).toEqual([handed[0], handed[3], handed[1], handed[2], handed[4], handed[5]])
})

it('stores the embed_sha of an edit handed over by index on the real default path', async () => {
  setPipelineFnForTesting((async () => async () => ({ data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => i / 1000) })) as never)
  const handed = files('stored', 3)
  for (const p of handed) fs.utimesSync(p, OLD_TIME, OLD_TIME)
  enqueueDirtyPathsSafe(handed, { alreadyResolved: true, dir: TMP })
  fs.writeFileSync(handed[2]!, 'export function storedFnEdited(): number {\n  return 9\n}\n')
  fs.utimesSync(handed[2]!, NEW_TIME, NEW_TIME)
  drainOnce(TMP)
  await pendingEmbeddings()
  for (const p of handed) {
    const entry = getFileEntry(resolveIndexPath(p), DB_PATH)
    expect(entry?.embedSha ?? null, `${p} was never embedded`).not.toBeNull()
    expect(entry?.embedSha, 'the stored embed_sha is not the sha of the bytes it embedded').toBe(entry?.sha)
  }
})
