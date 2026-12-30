import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { enqueueDirtyPathsSafe } from '../src/hooks_index.js'
import { querySymbols } from '../src/index_reader.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { normalizePath } from '../src/paths.js'
import * as parserModule from '../src/parser.js'
import { reconcileProject, runReconcile } from '../src/reconcile.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { gitInitInto } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

// PROVENANCE: HAND-DERIVED. 200 one-line files, each its own symbol, drained through the real queue, indexer and embed path with only the model stubbed (setPipelineFnForTesting is the seam embeddings.ts offers tests); the owed state is made the way an upgrade makes it, by clearing embed_sha under live chunks, as tests/embeddings_chunker_change_keeps_vectors.test.ts does through the provenance row.
const FILES = 200
// The size of one paced batch the task fixes, kept literal so the test does not agree with the source by construction.
const EMBED_BACKLOG_BATCH = 50

let prevEmbeddingsEnv: string | undefined
let gate: Promise<void> | null = null
// Text prefixes the stubbed model refuses to embed.
let refused: Set<string> = new Set()

beforeEach(() => {
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  setPipelineFnForTesting(
    (async () => async (text: string) => {
      if (gate !== null) await gate
      for (const prefix of refused) if (text.includes(prefix)) throw new Error('model refused this file')
      return { data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) }
    }) as never,
  )
})

afterEach(() => {
  gate = null
  refused = new Set()
  setPipelineFnForTesting(null)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
})

/** A LIKE pattern for this project's rows only: the database is shared by the rows of this file, and the fixture directory's own name is unique. */
function ownRows(dir: string): string {
  return `${normalizePath(dir)}/owed%`
}

/** A project of FILES untracked-but-listed source files, indexed and embedded through the real drain, then left owing every embed. */
async function indexedProjectOwingEveryEmbed(): Promise<{ dir: string; files: string[] }> {
  const dir = indexableDir()
  gitInitInto(dir)
  const files: string[] = []
  for (let i = 0; i < FILES; i++) {
    const file = path.join(dir, `owed${i}.ts`)
    fs.writeFileSync(file, Array.from({ length: 40 }, (_, j) => `export function owedFn${i}x${j}(): number { return ${i + j} }`).join('\n') + '\n')
    files.push(normalizePath(file))
  }
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'add', '-A'], { cwd: dir, stdio: 'ignore' })
  recordIndexedRoot(dir, globalDbPath())
  const first = reconcileProject({ cwd: dir })
  // Really added files are never limited.
  expect(first.added.length).toBe(FILES)
  expect(first.enqueued, 'a sweep over really new files did not queue all of them').toBe(FILES)
  while (drainOnce(dataDir()) > 0) await pendingEmbeddings()
  await pendingEmbeddings()
  const db = getDb(globalDbPath())
  const mine = ownRows(dir)
  const stamped = db.prepare(`SELECT COUNT(*) FROM files WHERE embed_sha = sha AND path LIKE ?`).pluck().get(mine) as number
  expect(stamped, 'the calibration drain did not embed every file').toBe(FILES)
  db.prepare('UPDATE files SET embed_sha = NULL WHERE path LIKE ?').run(mine)
  return { dir, files }
}

const canEmbed = isAvailable()

describe('a sweep queues the files that owe only an embed a few at a time', () => {
  it.skipIf(!canEmbed)('queues 50 of 200 owed files, says how many it left, and repeated sweeps and drains embed each file once', async () => {
    const { dir } = await indexedProjectOwingEveryEmbed()
    const embeds = new Map<string, number>()
    const real = parserModule.indexFileEmbeddings
    vi.spyOn(parserModule, 'indexFileEmbeddings').mockImplementation((filePath, dbPath, sha, onError) => {
      embeds.set(filePath, (embeds.get(filePath) ?? 0) + 1)
      return real(filePath, dbPath, sha, onError)
    })

    const dry = reconcileProject({ cwd: dir, dryRun: true })
    expect(dry.embedStale, 'an owed-only sweep queued more than one batch').toBe(EMBED_BACKLOG_BATCH)
    expect(dry.embedDeferred, 'a limited sweep did not say how many owed files it left').toBe(FILES - EMBED_BACKLOG_BATCH)

    const printed: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      printed.push(String(chunk))
      return true
    })
    expect(runReconcile({ cwd: dir, dryRun: true })).toBe(0)
    vi.mocked(process.stdout.write).mockRestore()
    expect(printed.join(''), 'the report did not say the sweep left owed files for later').toContain(`${FILES - EMBED_BACKLOG_BATCH} more files owe an embedding`)

    let sweeps = 0
    for (; sweeps < 10; sweeps++) {
      const swept = reconcileProject({ cwd: dir })
      if (swept.changed.length === 0) {
        expect(swept.embedDeferred).toBe(0)
        break
      }
      expect(swept.enqueued, `sweep ${sweeps + 1} queued more than a batch`).toBeLessThanOrEqual(EMBED_BACKLOG_BATCH)
      while (drainOnce(dataDir()) > 0) await pendingEmbeddings()
      await pendingEmbeddings()
    }
    expect(sweeps, 'the backlog never became empty').toBe(Math.ceil(FILES / EMBED_BACKLOG_BATCH))
    const owed = getDb(globalDbPath()).prepare('SELECT COUNT(*) FROM files WHERE (embed_sha IS NULL OR embed_sha != sha) AND path LIKE ?').pluck().get(ownRows(dir)) as number
    expect(owed, 'files still owe an embed after the sweeps').toBe(0)
    expect([...embeds.values()].filter((n) => n !== 1), 'a file was embedded other than once').toEqual([])
    expect(embeds.size).toBe(FILES)
  })

  it.skipIf(!canEmbed)('a file that fails to embed does not hold back the files after it', async () => {
    const { dir, files } = await indexedProjectOwingEveryEmbed()
    // The first batch of owed files cannot be embedded. git lists them in byte order of the path, which is the order the sweep takes them in.
    const byListing = files.map((f) => path.basename(f)).sort()
    const failingNames = byListing.slice(0, EMBED_BACKLOG_BATCH)
    const failing = new Set(failingNames.map((name) => `owedFn${/owed(\d+)\.ts/.exec(name)![1]}x`))
    refused = failing
    // A file whose text keeps its stored vectors needs no model call, so the files meant to fail start with none stored.
    const owedDb = getDb(globalDbPath())
    for (const file of files.filter((f) => failingNames.includes(path.basename(f)))) {
      owedDb.prepare('DELETE FROM chunk_vectors WHERE rowid IN (SELECT id FROM chunks WHERE file_path = ?)').run(file)
      owedDb.prepare('DELETE FROM chunks WHERE file_path = ?').run(file)
    }
    const rounds = Math.ceil(FILES / EMBED_BACKLOG_BATCH)
    for (let round = 0; round < rounds; round++) {
      reconcileProject({ cwd: dir })
      while (drainOnce(dataDir()) > 0) await pendingEmbeddings()
      await pendingEmbeddings()
    }
    const rows = getDb(globalDbPath()).prepare('SELECT path, embed_sha = sha AS done FROM files WHERE path LIKE ?').all(ownRows(dir)) as Array<{ path: string; done: number }>
    const doneNames = new Set(rows.filter((r) => r.done === 1).map((r) => path.basename(r.path)))
    const later = byListing.slice(EMBED_BACKLOG_BATCH)
    expect(later.filter((name) => !doneNames.has(name)), 'files after the failing batch were starved').toEqual([])
    expect(doneNames.size, 'the failing files should still owe their embed').toBe(FILES - EMBED_BACKLOG_BATCH)
  })

  it.skipIf(!canEmbed)('stores a real edit at the next drain while owed embeds wait on the model', async () => {
    const { dir, files } = await indexedProjectOwingEveryEmbed()
    let release: () => void = () => undefined
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const swept = reconcileProject({ cwd: dir })
    expect(swept.enqueued).toBe(EMBED_BACKLOG_BATCH)
    expect(drainOnce(dataDir())).toBe(EMBED_BACKLOG_BATCH)

    const edited = files[FILES - 1]!
    fs.writeFileSync(edited, 'export function editedWhileWaiting(): number { return 1 }\n')
    expect(enqueueDirtyPathsSafe([edited], { alreadyResolved: true })).toBe(1)
    expect(drainOnce(dataDir())).toBe(1)
    expect(querySymbols({ name: 'editedWhileWaiting', limit: 5 }, globalDbPath()).length, 'the edit waited for the embeds').toBe(1)

    release()
    await pendingEmbeddings()
  })
})
