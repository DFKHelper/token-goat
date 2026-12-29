/** A case-only rename that the worker indexes while embedding is switched off must not leave the file's chunks under the old spelling. `writeParseResult` carried the old row's embed stamp over whenever only the content hash matched, so once embedding came back on the file looked embedded and its chunks, keyed by file_path, kept naming a spelling no directory entry has. Platforms: the rename row runs on Windows and macOS (case-insensitive filesystems) and is skipped on Linux, where a case change is a different file; the unchanged-file row runs everywhere. */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { isCaseInsensitiveFs } from '../src/path_containment.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'

const hold = vi.hoisted(() => ({ on: false }))

// PROVENANCE: FORMAT-DERIVED from src/embed_preflight.ts::modelDownloadHeld, the check src/worker.ts makeIndexer makes before it queues an embed; a held download is how a worker pass indexes a file while its embedding is put off.
vi.mock('../src/embed_preflight.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  modelDownloadHeld: () => hold.on,
}))

// PROVENANCE: HAND-DERIVED. Forty one-line exported functions, enough that the chunker produces more than one chunk and far under any size threshold.
const SOURCE = Array.from({ length: 40 }, (_, i) => `export function renameChunkFn${i}(): number { return ${i} }`).join('\n') + '\n'

function classifyVec0(): 'working' | 'broken' | 'absent' {
  const req = createRequire(import.meta.url)
  try {
    req.resolve('sqlite-vec')
  } catch {
    return 'absent'
  }
  try {
    const sqliteVec = req('sqlite-vec') as { load: (db: unknown) => void }
    const probe = new Database(':memory:')
    sqliteVec.load(probe)
    probe.prepare('SELECT vec_version()').get()
    probe.close()
    return 'working'
  } catch {
    return 'broken'
  }
}

const canExerciseRealEmbed = classifyVec0() === 'working' && isAvailable()

let TMP: string
let DB_PATH: string
let SRC: string
let prevEmbeddingsEnv: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-rename-chunks-'))
  DB_PATH = path.join(TMP, 'global.db')
  SRC = normalizePath(path.join(TMP, 'rename_chunks.ts'))
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
  hold.on = false
  setPipelineFnForTesting(
    (async () => async (text: string) => ({
      data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700),
    })) as never,
  )
})

afterEach(() => {
  setPipelineFnForTesting(null)
  if (prevEmbeddingsEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbeddingsEnv
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function chunkRows(): { id: number; file_path: string }[] {
  return getDb(DB_PATH).prepare('SELECT id, file_path FROM chunks ORDER BY id').all() as { id: number; file_path: string }[]
}

function enqueue(p: string): void {
  fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${p}\n`)
}

async function drainAndSettle(p: string): Promise<void> {
  enqueue(p)
  drainOnce(TMP)
  await pendingEmbeddings()
}

async function indexAndEmbed(): Promise<{ id: number; file_path: string }[]> {
  fs.writeFileSync(SRC, SOURCE, 'utf8')
  for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: TMP, encoding: 'utf-8' })
  await drainAndSettle(SRC)
  const rows = chunkRows()
  expect(rows.length, 'the fixture produced no chunks, so the rows below prove nothing').toBeGreaterThan(1)
  return rows
}

describe.skipIf(!canExerciseRealEmbed)('worker pass after a case-only rename made with embedding off', () => {
  it.runIf(isCaseInsensitiveFs())('stores the chunks under the new spelling only', async () => {
    await indexAndEmbed()
    const renamed = normalizePath(path.join(TMP, 'Rename_Chunks.ts'))
    fs.renameSync(SRC, renamed)

    hold.on = true
    await drainAndSettle(renamed)
    hold.on = false
    await drainAndSettle(renamed)

    const spellings = [...new Set(chunkRows().map((r) => r.file_path))]
    expect(spellings, 'the chunks kept the pre-rename spelling, which no directory entry has').toEqual([renamed])
  })

  it('keeps the stamp of a file whose path and content did not change, so it is not embedded again', async () => {
    const before = await indexAndEmbed()
    const stampBefore = getDb(DB_PATH).prepare('SELECT embed_sha FROM files').pluck().get()
    expect(stampBefore, 'calibration: the first pass must have stamped the file').toBeTruthy()

    getDb(DB_PATH).prepare('UPDATE files SET parser_sha = ?').run('0000000000000000')
    hold.on = true
    await drainAndSettle(SRC)
    hold.on = false
    await drainAndSettle(SRC)

    expect(getDb(DB_PATH).prepare('SELECT embed_sha FROM files').pluck().get(), 'the reparse dropped the stamp of an unmoved file').toBe(stampBefore)
    expect(chunkRows(), 'an unmoved, unchanged file was embedded again').toEqual(before)
  })
})
