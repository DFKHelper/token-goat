// Provenance: HAND-DERIVED fixtures (file contents, symbol names); the repositories, submodule and linked worktree are made by real git, the drain and sweep are production.

/** A reconcile request for a submodule root is swept when the index already holds one of its files, and dropped otherwise. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { appendDirtyQueuePaths, appendReconcileRequest } from '../src/dirty_queue.js'
import { querySymbols } from '../src/index_reader.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { drainReconcileRequestsAsync } from '../src/reconcile_requests.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { indexableDir } from './helpers/temp-config.js'

const OLD_SYMBOL = 'subSweepOldSym'
const NEW_SYMBOL = 'subSweepNewSym'
const fn = (name: string): string => `export function ${name}(): number {\n  return 1\n}\n`
const scratch: string[] = []

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

function drainAll(dir: string): void {
  while (drainOnce(dir) > 0) { /* index what the queue names */ }
}

interface Fixture {
  dir: string
  dbPath: string
  outer: string
  sub: string
}

/** An outer repository holding a real submodule `sub` with one tracked file `lib.ts`; the outer root is registered as indexed. */
function fixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sub-sweep-'))
  scratch.push(dir)
  const source = indexableDir()
  scratch.push(source)
  fs.writeFileSync(path.join(source, 'lib.ts'), fn(OLD_SYMBOL))
  git(source, 'init', '-q')
  git(source, 'add', '-A')
  git(source, 'commit', '-qm', 'init')
  const outer = indexableDir()
  scratch.push(outer)
  fs.writeFileSync(path.join(outer, 'top.ts'), fn('subSweepTop'))
  git(outer, 'init', '-q')
  git(outer, 'submodule', 'add', '-q', source, 'sub')
  git(outer, 'add', '-A')
  git(outer, 'commit', '-qm', 'init')
  return { dir, dbPath: path.join(dir, 'global.db'), outer, sub: path.join(outer, 'sub') }
}

afterEach(async () => {
  await pendingEmbeddings()
  closeAllDbs()
  for (const p of scratch.splice(0)) fs.rmSync(p, { recursive: true, force: true })
})

describe('a reconcile request for a submodule', () => {
  it('sweeps it when the index already holds one of its files, and the new symbol resolves', async () => {
    const fx = fixture()
    appendDirtyQueuePaths(fx.dir, [path.join(fx.outer, 'top.ts'), path.join(fx.sub, 'lib.ts')])
    drainAll(fx.dir)
    recordIndexedRoot(fx.outer, fx.dbPath)
    fs.writeFileSync(path.join(fx.sub, 'fresh.ts'), fn(NEW_SYMBOL))
    appendReconcileRequest(fx.dir, fx.sub)
    expect(await drainReconcileRequestsAsync(fx.dir), 'the submodule is swept').toBe(1)
    drainAll(fx.dir)
    await pendingEmbeddings()
    expect(querySymbols({ name: NEW_SYMBOL }, fx.dbPath), 'the new file of the submodule reaches the index').toHaveLength(1)
  })

  it('adds nothing for a submodule the index holds no file of', async () => {
    const fx = fixture()
    appendDirtyQueuePaths(fx.dir, [path.join(fx.outer, 'top.ts')])
    drainAll(fx.dir)
    recordIndexedRoot(fx.outer, fx.dbPath)
    fs.writeFileSync(path.join(fx.sub, 'fresh.ts'), fn(NEW_SYMBOL))
    appendReconcileRequest(fx.dir, fx.sub)
    expect(await drainReconcileRequestsAsync(fx.dir), 'a submodule never indexed is dropped').toBe(0)
    drainAll(fx.dir)
    expect(querySymbols({ name: NEW_SYMBOL }, fx.dbPath), 'nothing of it is indexed').toHaveLength(0)
  })

  it('is dropped when no indexed root holds the folder', async () => {
    const fx = fixture()
    appendDirtyQueuePaths(fx.dir, [path.join(fx.sub, 'lib.ts')])
    drainAll(fx.dir)
    fs.writeFileSync(path.join(fx.sub, 'fresh.ts'), fn(NEW_SYMBOL))
    appendReconcileRequest(fx.dir, fx.sub)
    expect(await drainReconcileRequestsAsync(fx.dir), 'a folder under no indexed root is dropped').toBe(0)
  })

  it('keeps its own sweep when the submodule is an indexed root of its own', async () => {
    const fx = fixture()
    appendDirtyQueuePaths(fx.dir, [path.join(fx.sub, 'lib.ts')])
    drainAll(fx.dir)
    recordIndexedRoot(fx.outer, fx.dbPath)
    recordIndexedRoot(fx.sub, fx.dbPath)
    fs.writeFileSync(path.join(fx.sub, 'fresh.ts'), fn(NEW_SYMBOL))
    appendReconcileRequest(fx.dir, fx.sub)
    expect(await drainReconcileRequestsAsync(fx.dir), 'a nested indexed root is swept as before').toBe(1)
  })

  it('does not sweep a linked worktree inside the project into the outer index', async () => {
    const fx = fixture()
    const wt = path.join(fx.outer, 'wt')
    git(fx.outer, 'worktree', 'add', '-q', '--detach', wt)
    appendDirtyQueuePaths(fx.dir, [path.join(fx.outer, 'top.ts'), path.join(wt, 'top.ts')])
    drainAll(fx.dir)
    recordIndexedRoot(fx.outer, fx.dbPath)
    fs.writeFileSync(path.join(wt, 'fresh.ts'), fn(NEW_SYMBOL))
    appendReconcileRequest(fx.dir, wt)
    expect(await drainReconcileRequestsAsync(fx.dir), 'a linked worktree is dropped').toBe(0)
  })
})
