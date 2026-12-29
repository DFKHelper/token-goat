/** A project that turns embeddings on while the user config turns them off still gets its backlog from the idle sweep, the model stays unloaded when no project wants embeddings, and offline mode downloads nothing. Provenance: HAND-DERIVED from the case text. The user config and the project file are real TOML files read through loadConfig, the files are stamped the way `token-goat index` stamps them (`disabled:` plus the sha), and the rows run the real loop (queue, drain, index, vectors) with only the model's pipeline swapped for a counting stand-in. */
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { DEFAULT_DIM, isAvailable, setPipelineFnForTesting } from '../src/embeddings.js'
import { disabledEmbedSha } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { drainOnce, pendingEmbeddings, runWorkerLoop } from '../src/worker.js'

const OFF = '[indexing]\nembeddings_enabled = false\n'
const ON = '[indexing]\nembeddings_enabled = true\n'

/** Same probe tests/worker_project_config.test.ts gates its sweep cases on: the sweep only runs once embeddings could actually be written. */
function vec0Works(): boolean {
  const req = createRequire(import.meta.url)
  try {
    const sqliteVec = req('sqlite-vec') as { load: (db: unknown) => void }
    const probe = new Database(':memory:')
    sqliteVec.load(probe)
    probe.close()
    return true
  } catch {
    return false
  }
}

const canRunSweep = vec0Works() && isAvailable()

let TMP: string
let DB_PATH: string
let WANTS: string
let REFUSES: string
let prevEmbeddingsEnv: string | undefined
let prevOffline: string | undefined
let prevModelCache: string | undefined
let prevUserConfig: string | null
let cwdSpy: ReturnType<typeof vi.spyOn>
let loaderCalls = 0

function writeFile(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
  return normalizePath(file)
}

function source(name: string): string {
  return Array.from({ length: 40 }, (_, i) => `export function ${name}${i}(): number { return ${i} }`).join('\n') + '\n'
}

function row(file: string): { path: string; sha: string; embed_sha: string | null } {
  const rows = getDb(DB_PATH).prepare('SELECT path, sha, embed_sha FROM files').all() as Array<{ path: string; sha: string; embed_sha: string | null }>
  const hit = rows.find((r) => r.path.toLowerCase() === file.toLowerCase())
  if (hit === undefined) throw new Error(`no files row for ${file}; rows: ${rows.map((r) => r.path).join(', ')}`)
  return hit
}

function vectorCount(): number {
  return getDb(DB_PATH).prepare('SELECT COUNT(*) FROM chunk_vectors').pluck().get() as number
}

/** Index both files with their projects as they are now, then stamp each of them as `token-goat index` does while embeddings are off. */
async function indexedAndStampedDisabled(): Promise<void> {
  for (const project of ['wants', 'refuses']) {
    for (const args of [['init'], ['add', '-A']]) spawnSync('git', args, { cwd: path.join(TMP, project), encoding: 'utf-8' })
  }
  fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${WANTS}\n${REFUSES}\n`)
  // Indexed while embeddings are off, which is how a file comes to carry the `disabled:` stamp.
  process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'false'
  expect(drainOnce(TMP)).toBe(2)
  await pendingEmbeddings()
  delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  expect(loaderCalls, 'calibration: indexing with embeddings off loaded no model').toBe(0)
  for (const file of [WANTS, REFUSES]) expect(row(file).embed_sha, `calibration: ${file} is stamped disabled`).toBe(disabledEmbedSha(row(file).sha))
}

/** Run the real loop for a fixed number of cycles, which also counts them so a row can say the loop ran. */
async function runLoop(cycles: number, until: () => boolean = () => false): Promise<number> {
  let seen = 0
  await runWorkerLoop(TMP, 10, () => {
    seen += 1
    return seen > cycles || (seen % 5 === 0 && until())
  })
  await pendingEmbeddings()
  return seen
}

beforeEach(() => {
  // Not under the OS temp dir: the idle sweep skips temp-dir paths, and these have to be ones it keeps. tests/.tg-* is gitignored.
  TMP = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tg-worker-global-off-'))
  DB_PATH = path.join(TMP, 'global.db')
  writeFile(path.join(TMP, 'wants', 'package.json'), '{}\n')
  WANTS = writeFile(path.join(TMP, 'wants', 'src', 'wants.ts'), source('wantsFn'))
  writeFile(path.join(TMP, 'refuses', 'package.json'), '{}\n')
  REFUSES = writeFile(path.join(TMP, 'refuses', 'src', 'refuses.ts'), source('refusesFn'))
  prevEmbeddingsEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  prevOffline = process.env['TOKEN_GOAT_OFFLINE']
  prevModelCache = process.env['TOKEN_GOAT_MODEL_CACHE_DIR']
  // The suite forces embeddings off through the environment, which outranks every file; unset, the files decide.
  delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
  delete process.env['TOKEN_GOAT_OFFLINE']
  prevUserConfig = fs.existsSync(configPath()) ? fs.readFileSync(configPath(), 'utf8') : null
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
  fs.writeFileSync(configPath(), OFF)
  loaderCalls = 0
  // A model another row loaded stays cached for the process, which would let a count of zero mean nothing here.
  clearModuleCaches()
  setPipelineFnForTesting(
    (async () => {
      loaderCalls += 1
      return async (text: string) => ({ data: Float32Array.from({ length: DEFAULT_DIM }, (_, i) => ((text.length + i) % 17) / 1700) })
    }) as never,
  )
  // Where the daemon runs: runDetachedWorkerDaemon chdirs to os.tmpdir() before its first drain.
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(os.tmpdir())
})

afterEach(() => {
  cwdSpy.mockRestore()
  setPipelineFnForTesting(null)
  if (prevUserConfig === null) fs.rmSync(configPath(), { force: true })
  else fs.writeFileSync(configPath(), prevUserConfig)
  for (const [key, prev] of [['TOKEN_GOAT_EMBEDDINGS_ENABLED', prevEmbeddingsEnv], ['TOKEN_GOAT_OFFLINE', prevOffline], ['TOKEN_GOAT_MODEL_CACHE_DIR', prevModelCache]] as const) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe.skipIf(!canRunSweep)('the idle sweep with embeddings off in the user config', () => {
  it('embeds the files of a project that turns them on, and leaves the other project stamped disabled', async () => {
    writeFile(path.join(TMP, 'wants', '.token-goat.toml'), ON)
    await indexedAndStampedDisabled()
    expect(row(WANTS).embed_sha, 'calibration: the file starts out stamped disabled').toBe(disabledEmbedSha(row(WANTS).sha))
    expect(vectorCount(), 'calibration: no vectors to start with').toBe(0)

    await runLoop(200, () => row(WANTS).embed_sha === row(WANTS).sha)

    expect(row(WANTS).embed_sha).toBe(row(WANTS).sha)
    expect(vectorCount()).toBeGreaterThan(0)
    expect(row(REFUSES).embed_sha, 'a project that says nothing follows the user config, which is off').toBe(disabledEmbedSha(row(REFUSES).sha))
  })

  it('never loads the model while no project wants embeddings, and does load it once one does', async () => {
    await indexedAndStampedDisabled()
    const cycles = await runLoop(30)
    expect(cycles, 'calibration: the loop ran').toBeGreaterThan(5)
    expect(loaderCalls).toBe(0)
    expect(vectorCount()).toBe(0)

    // The same files and loop with one project turned on: the count above counted something.
    writeFile(path.join(TMP, 'wants', '.token-goat.toml'), ON)
    await runLoop(200, () => row(WANTS).embed_sha === row(WANTS).sha)
    expect(loaderCalls, 'calibration: the stand-in is the loader the sweep reaches').toBeGreaterThan(0)
    expect(row(WANTS).embed_sha).toBe(row(WANTS).sha)
  })

  it('downloads nothing in offline mode when the model is not on the machine, and leaves the file to embed later', async () => {
    writeFile(path.join(TMP, 'wants', '.token-goat.toml'), ON)
    await indexedAndStampedDisabled()
    process.env['TOKEN_GOAT_OFFLINE'] = '1'
    process.env['TOKEN_GOAT_MODEL_CACHE_DIR'] = path.join(TMP, 'empty-model-cache')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      const cycles = await runLoop(30)
      expect(cycles, 'calibration: the loop ran').toBeGreaterThan(5)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(loaderCalls).toBe(0)
      expect(row(WANTS).embed_sha, 'the file keeps its stamp until the model may be fetched').toBe(disabledEmbedSha(row(WANTS).sha))
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
