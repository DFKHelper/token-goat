/** A reconcile sweep that lands in the middle of the idle embed walk does not restart it: the walk under way finishes, then one more follows. Restarting mid-walk meant that with many projects and a sweep every few minutes the files late in path order were never reached. Shown by the batches of paths the walk asks the queue for (their order and counts), with the queue append stubbed to record them and leave the files owed. Driven on the real default wiring (`runWorkerLoop` with its own drain and sweep); only the embedding backend is stubbed and the indexed-root check is held true. Provenance: HAND-DERIVED. 120 one-line files; the walk takes 50 owed files per batch, so its batches are 50, 50, 20 by construction. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as DirtyQueueModule from '../src/dirty_queue.js'
import { closeAllDbs } from '../src/db.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { modelFilesPresent } from '../src/embed_model.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings, runWorkerLoop } from '../src/worker.js'

const rec = vi.hoisted(() => ({ on: false, batches: [] as string[][] }))

vi.mock('../src/indexed_roots.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), isIndexedRoot: () => true }))
vi.mock('../src/dirty_queue.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DirtyQueueModule>()
  return {
    ...actual,
    appendDirtyQueuePaths: (dir: string, paths: readonly string[]) => {
      if (!rec.on) return actual.appendDirtyQueuePaths(dir, paths)
      // Only the walk's own batches: the data dir is also the project here, so the sweep queues its database files too.
      if (paths.every((p) => /\/f\d{3}\.ts$/.test(p))) rec.batches.push([...paths])
      return true
    },
  }
})

const canEmbed = isAvailable() && modelFilesPresent()
const FILES = 120

let TMP: string
let prevEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tg-sweep-mid-'))
  prevEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  rec.on = false
  rec.batches = []
  setPipelineFnForTesting((async () => async (text: string) => ({ data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) })) as never)
})

afterEach(() => {
  rec.on = false
  setPipelineFnForTesting(null)
  if (prevEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEnv
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

it.skipIf(!canEmbed)('lets the walk under way finish when a sweep lands in it, then walks once more', async () => {
  const paths: string[] = []
  for (let i = 0; i < FILES; i++) {
    const p = normalizePath(path.join(TMP, `f${String(i).padStart(3, '0')}.ts`))
    fs.writeFileSync(p, `export function midWalkFn${i}(): number { return ${i} }\n`, 'utf8')
    paths.push(p)
  }
  for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: TMP, encoding: 'utf-8' })
  fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${paths.join('\n')}\n`)
  // Indexed with embeddings off, so every file is stamped `disabled:` and owes an embed once they are on.
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'false'
  let drained = 0
  for (let n = drainOnce(TMP); n > 0; n = drainOnce(TMP)) drained += n
  expect(drained).toBe(FILES)
  await pendingEmbeddings()
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'

  rec.on = true
  const { appendReconcileRequest } = await import('../src/dirty_queue.js')
  let requested = false
  let cycles = 0
  await runWorkerLoop(TMP, 10, () => {
    cycles += 1
    if (!requested && rec.batches.length === 1) {
      requested = true
      expect(appendReconcileRequest(TMP, TMP)).toBe(true)
    }
    return cycles > 1500 || rec.batches.length >= 6
  })
  rec.on = false

  const walk = [paths.slice(0, 50), paths.slice(50, 100), paths.slice(100)]
  expect(rec.batches, 'the walk under way finished, then one more walk followed').toEqual([...walk, ...walk])
})
