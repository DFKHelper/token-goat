// Provenance: HAND-DERIVED. The files and symbol names are written here and read by the real parser; the queue cap, the drain, the sweep and the index are the production ones (drainOnce on its default indexer, drainReconcileRequestsAsync, reconcileProjectWith), and only the cap size is lowered through the module's own override.
/** A project whose paths do not fit the dirty queue's cap still ends fully indexed: each compaction keeps the paths that fit and asks for a sweep, the drain indexes them and the sweep queues the rest, until both queue files are empty. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { appendDirtyQueuePaths, dirtyQueuePathFor, listDrainingFiles, reconcileRequestPathFor, DIRTY_QUEUE_MAX_BYTES, dirtyQueueCap } from '../src/dirty_queue.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { querySymbols } from '../src/index_reader.js'
import { drainReconcileRequestsAsync } from '../src/reconcile_requests.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { indexableDir } from './helpers/temp-config.js'

const FILE_COUNT = 40
/** The most chain rounds a run may take; a run that needs more has stopped making progress. */
const MAX_ROUNDS = 40
const scratch: string[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(async () => {
  vi.useRealTimers()
  dirtyQueueCap.bytes = DIRTY_QUEUE_MAX_BYTES
  await pendingEmbeddings()
  closeAllDbs()
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8' })
  expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0)
}

const symbolOf = (i: number): string => `largeProjectSym${i}`

interface Fixture {
  readonly dir: string
  readonly dbPath: string
  readonly repo: string
  readonly files: string[]
}

/** A data directory and a project of {@link FILE_COUNT} files, none indexed, the project marked indexed on purpose. `git` makes it a repository the sweep can list. */
function project(useGit: boolean): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-large-project-'))
  scratch.push(dir)
  const repo = indexableDir()
  const files: string[] = []
  for (let i = 0; i < FILE_COUNT; i++) {
    const file = path.join(repo, `a_module_with_a_rather_long_file_name_${String(i).padStart(3, '0')}.ts`)
    fs.writeFileSync(file, `export function ${symbolOf(i)}(): number {\n  return ${i}\n}\n`)
    files.push(file)
  }
  if (useGit) {
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'files')
  } else {
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"nogit-large-project"}\n')
  }
  const dbPath = path.join(dir, 'global.db')
  recordIndexedRoot(repo, dbPath)
  return { dir, dbPath, repo, files }
}

function queueFilesLeft(dir: string): string[] {
  const live = dirtyQueuePathFor(dir)
  const request = reconcileRequestPathFor(dir)
  return [live, request, `${request}.draining`, ...listDrainingFiles(live)].filter((p) => fs.existsSync(p) && fs.statSync(p).size > 0)
}

/** The cap a queue of every path of the project is 60 percent over, so the half-cap budget holds about 30 percent of the paths. */
function capFor(files: readonly string[]): number {
  const bytes = files.reduce((n, f) => n + Buffer.byteLength(f) + 8, 0)
  return Math.floor(bytes * 0.6)
}

/** The real chain: drain the queue, sweep the requests, again, until both queue files are empty or the round count is spent. Each round moves the clock past the sweep window. */
async function runChain(fx: Fixture): Promise<number> {
  const start = Date.now()
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    vi.setSystemTime(start + round * 40_000)
    drainOnce(fx.dir)
    await drainReconcileRequestsAsync(fx.dir)
    if (queueFilesLeft(fx.dir).length === 0) return round
  }
  return MAX_ROUNDS
}

function unindexed(fx: Fixture): number[] {
  return fx.files.map((_, i) => i).filter((i) => querySymbols({ name: symbolOf(i) }, fx.dbPath).length === 0)
}

describe('a project larger than the dirty queue cap', () => {
  it('ends fully indexed through the cap, the drain and the sweep, for a repository', async () => {
    const fx = project(true)
    dirtyQueueCap.bytes = capFor(fx.files)

    appendDirtyQueuePaths(fx.dir, fx.files)
    const rounds = await runChain(fx)

    expect(queueFilesLeft(fx.dir), `queue files left after ${rounds} rounds`).toEqual([])
    expect(unindexed(fx), 'files never indexed').toEqual([])
  })

  it('loses no path for a project the sweep does not accept', async () => {
    const fx = project(false)
    dirtyQueueCap.bytes = capFor(fx.files)

    appendDirtyQueuePaths(fx.dir, fx.files)
    const rounds = await runChain(fx)

    expect(queueFilesLeft(fx.dir), `queue files left after ${rounds} rounds`).toEqual([])
    expect(unindexed(fx), 'files never indexed').toEqual([])
  })
})
