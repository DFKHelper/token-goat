/** Files a full dirty queue left out are embedded after the sweep that replaced their paths: the idle pass over files without vectors starts again after a cycle in which a reconcile sweep ran, and only then; a finished pass over an unchanged project does not start again on every idle cycle. Driven on the real default wiring (`runWorkerLoop` with its own drain, indexer and sweep); only the embedding backend is stubbed and the indexed-root check is held true, as tests/reconcile_requests_budget_cut_progress.test.ts does. Provenance: HAND-DERIVED. One fixture file whose rows follow from the source text. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { appendReconcileRequest } from '../src/dirty_queue.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { modelFilesPresent } from '../src/embed_model.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings, runWorkerLoop } from '../src/worker.js'

vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))

const SOURCE = Array.from({ length: 40 }, (_, i) => `export function sweepWalkFn${i}(): number { return ${i} }`).join('\n') + '\n'
const canEmbed = isAvailable() && modelFilesPresent()

let TMP: string
let DB_PATH: string
let SRC: string
let prevEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tg-sweep-walk-'))
  DB_PATH = path.join(TMP, 'global.db')
  SRC = normalizePath(path.join(TMP, 'walk.ts'))
  prevEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting((async () => async (text: string) => ({ data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) })) as never)
})

afterEach(() => {
  setPipelineFnForTesting(null)
  if (prevEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEnv
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

const embedSha = (): string | null => getDb(DB_PATH).prepare('SELECT embed_sha FROM files').pluck().get() as string | null
const dropEmbeds = (): void => {
  getDb(DB_PATH).exec('DELETE FROM chunk_vectors; DELETE FROM chunks; UPDATE files SET embed_sha = NULL')
}

/** Cycles of the real loop, calling `each` with the 1-based cycle number; stops when it returns true or at `max`. */
async function loop(each: (cycle: number) => boolean, max: number): Promise<void> {
  let cycles = 0
  await runWorkerLoop(TMP, 10, () => {
    cycles += 1
    return cycles > max || each(cycles)
  })
  await pendingEmbeddings()
}

it.skipIf(!canEmbed)('embeds the files a sweep left without vectors, once per sweep and not on every idle cycle', async () => {
  fs.writeFileSync(SRC, SOURCE, 'utf8')
  for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: TMP, encoding: 'utf-8' })
  fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${SRC}\n`)
  expect(drainOnce(TMP)).toBe(1)
  await pendingEmbeddings()
  dropEmbeds()
  expect(embedSha(), 'calibration: the drain left the file without vectors').toBeNull()

  // One loop throughout: the walk's cursor lives inside it. Stages: first walk finishes; embeds dropped and 40 idle cycles pass (no new walk); a sweep request arrives (the walk returns); embeds dropped again and 40 idle cycles pass (spent).
  let stage = 'first walk'
  let stageStart = 0
  const seen: Record<string, string | null> = {}
  await loop((c) => {
    if (stage === 'first walk' && c >= 40 && embedSha() !== null) {
      dropEmbeds()
      stage = 'idle'
      stageStart = c
    } else if (stage === 'idle' && c - stageStart >= 40) {
      seen['idle'] = embedSha()
      expect(appendReconcileRequest(TMP, TMP)).toBe(true)
      stage = 'sweep'
      stageStart = c
    } else if (stage === 'sweep' && embedSha() !== null) {
      seen['sweep'] = embedSha()
      dropEmbeds()
      stage = 'spent'
      stageStart = c
    } else if (stage === 'spent' && c - stageStart >= 40) {
      seen['spent'] = embedSha()
      return true
    }
    return false
  }, 1500)

  expect(seen['idle'], 'idle cycles alone must not restart a finished walk').toBeNull()
  expect(seen['sweep'], 'the sweep left the file without vectors and the walk never came back').not.toBeNull()
  expect(seen['spent'], 'one sweep owes one walk').toBeNull()
})
