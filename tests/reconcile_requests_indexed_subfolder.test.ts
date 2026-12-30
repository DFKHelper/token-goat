// Provenance: HAND-DERIVED fixtures (file contents, symbol names); the repositories are made by real git, the index rows by the real drain, the sweep is production.

/** A reconcile request is swept for the folder that was indexed, which can sit below the repository top level or outside git. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { cmdIndex } from '../src/cli.js'
import { closeAllDbs } from '../src/db.js'
import { appendDirtyQueuePaths, appendReconcileRequest } from '../src/dirty_queue.js'
import { querySymbols } from '../src/index_reader.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { drainReconcileRequestsAsync } from '../src/reconcile_requests.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'
import { indexableDir } from './helpers/temp-config.js'

const fn = (name: string): string => `export function ${name}(): number {\n  return 1\n}\n`
const scratch: string[] = []
const ceilingBefore = process.env.GIT_CEILING_DIRECTORIES

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

function drainAll(dir: string): void {
  // Bounded: a drain that keeps handing a path back must fail its row on an assertion, not hang it.
  for (let cycle = 0; cycle < 8 && drainOnce(dir) > 0; cycle++) { /* index what the queue names */ }
}

async function settle(dir: string): Promise<void> {
  drainAll(dir)
  await pendingEmbeddings()
}

/** A data folder and a repository whose packages `a` and `b` each hold one indexed file; only `packages/a` is recorded as an indexed root. */
function monorepo(packages: string[] = ['a', 'b']): { dir: string; dbPath: string; top: string; pkg: (name: string) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-subroot-data-'))
  scratch.push(dir)
  const top = indexableDir()
  scratch.push(top)
  for (const name of packages) {
    fs.mkdirSync(path.join(top, 'packages', name), { recursive: true })
    fs.writeFileSync(path.join(top, 'packages', name, 'package.json'), '{"name":"p"}\n')
    fs.writeFileSync(path.join(top, 'packages', name, 'old.ts'), fn(`old${name}Sym`))
  }
  git(top, 'init', '-q')
  git(top, 'add', '-A')
  git(top, 'commit', '-qm', 'init')
  return { dir, dbPath: path.join(dir, 'global.db'), top, pkg: (name) => path.join(top, 'packages', name) }
}

afterEach(async () => {
  if (ceilingBefore === undefined) delete process.env.GIT_CEILING_DIRECTORIES
  else process.env.GIT_CEILING_DIRECTORIES = ceilingBefore
  await pendingEmbeddings()
  closeAllDbs()
  for (const p of scratch.splice(0)) fs.rmSync(p, { recursive: true, force: true })
})

describe('a reconcile request whose repository top level was not indexed but a folder below it was', () => {
  for (const from of ['the indexed folder', 'the top level'] as const) {
    it(`finds a new file of the indexed folder after a request from ${from}`, async () => {
      const m = monorepo()
      appendDirtyQueuePaths(m.dir, [path.join(m.pkg('a'), 'old.ts')])
      await settle(m.dir)
      recordIndexedRoot(m.pkg('a'), m.dbPath)
      fs.writeFileSync(path.join(m.pkg('a'), 'fresh.ts'), fn('freshASym'))
      appendReconcileRequest(m.dir, from === 'the top level' ? m.top : m.pkg('a'))
      expect(await drainReconcileRequestsAsync(m.dir), 'the indexed folder is swept').toBe(1)
      await settle(m.dir)
      expect(querySymbols({ name: 'freshASym' }, m.dbPath), 'the new file reaches the index').toHaveLength(1)
    })
  }

  it('gives a sibling package that was not indexed no rows', async () => {
    const m = monorepo()
    appendDirtyQueuePaths(m.dir, [path.join(m.pkg('a'), 'old.ts')])
    await settle(m.dir)
    recordIndexedRoot(m.pkg('a'), m.dbPath)
    fs.writeFileSync(path.join(m.pkg('b'), 'fresh.ts'), fn('freshBSym'))
    appendReconcileRequest(m.dir, m.top)
    await drainReconcileRequestsAsync(m.dir)
    await settle(m.dir)
    expect(querySymbols({ name: 'freshBSym' }, m.dbPath), 'the sibling was never indexed').toHaveLength(0)
  })

  it('sweeps nothing in a repository no folder of which was indexed', async () => {
    const m = monorepo()
    fs.writeFileSync(path.join(m.pkg('a'), 'fresh.ts'), fn('freshASym'))
    appendReconcileRequest(m.dir, m.pkg('a'))
    expect(await drainReconcileRequestsAsync(m.dir), 'never indexed on purpose').toBe(0)
    await settle(m.dir)
    expect(querySymbols({ name: 'freshASym' }, m.dbPath)).toHaveLength(0)
  })

  it('sweeps at most four indexed folders for one request and logs the ones it left', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f']
    const m = monorepo(names)
    for (const name of names) recordIndexedRoot(m.pkg(name), m.dbPath)
    appendReconcileRequest(m.dir, m.top)
    expect(await drainReconcileRequestsAsync(m.dir), 'the bound holds').toBe(4)
    const log = fs.readFileSync(workerErrorLogPath(m.dir), 'utf8')
    const left = log.split('\n').filter((line) => line.includes('left for a later request'))
    expect(left, 'one line names what was left').toHaveLength(1)
    expect(left[0], 'it names both folders it left').toMatch(/packages[\\/]e.*packages[\\/]f/)
  })
})

describe('a reconcile request for a folder outside git that was indexed with --walk', () => {
  function plainFolder(): { dir: string; dbPath: string; root: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-walk-data-'))
    scratch.push(dir)
    const root = indexableDir()
    scratch.push(root)
    // The scratch folder is made under the checkout when TMPDIR is there; the ceiling keeps git from finding that repository, so the folder is outside git as the rows need.
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(root)
    // A marker file makes the folder its own project; without one the index records the checkout above it.
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"plain"}\n')
    fs.writeFileSync(path.join(root, 'old.ts'), fn('walkOldSym'))
    return { dir, dbPath: path.join(dir, 'global.db'), root }
  }

  it('reindexes a changed file and finds a new one', async () => {
    const w = plainFolder()
    await cmdIndex(w.root, { walk: true, dbPath: w.dbPath, embed: false })
    fs.writeFileSync(path.join(w.root, 'old.ts'), fn('walkPatchedSym') + '// patched\n')
    fs.writeFileSync(path.join(w.root, 'fresh.ts'), fn('walkFreshSym'))
    appendReconcileRequest(w.dir, w.root)
    expect(await drainReconcileRequestsAsync(w.dir), 'the folder is swept').toBe(1)
    await settle(w.dir)
    expect(querySymbols({ name: 'walkPatchedSym' }, w.dbPath), 'the changed file is reindexed').toHaveLength(1)
    expect(querySymbols({ name: 'walkFreshSym' }, w.dbPath), 'the new file is found').toHaveLength(1)
    expect(querySymbols({ name: 'walkOldSym' }, w.dbPath), 'the old symbol is gone, the row was kept and updated').toHaveLength(0)
  })

  it('does not delete the rows of files that are still there', async () => {
    const w = plainFolder()
    await cmdIndex(w.root, { walk: true, dbPath: w.dbPath, embed: false })
    appendReconcileRequest(w.dir, w.root)
    await drainReconcileRequestsAsync(w.dir)
    await settle(w.dir)
    expect(querySymbols({ name: 'walkOldSym' }, w.dbPath), 'an untouched file keeps its row').toHaveLength(1)
  })

  it('does not walk a folder that is not an indexed root', async () => {
    const w = plainFolder()
    fs.writeFileSync(path.join(w.root, 'fresh.ts'), fn('walkFreshSym'))
    appendReconcileRequest(w.dir, w.root)
    expect(await drainReconcileRequestsAsync(w.dir), 'not indexed').toBe(0)
    await settle(w.dir)
    expect(querySymbols({ name: 'walkFreshSym' }, w.dbPath)).toHaveLength(0)
  })

  it('never walks the home folder, even when it is recorded as an indexed root', async () => {
    const w = plainFolder()
    recordIndexedRoot(os.homedir(), w.dbPath)
    appendReconcileRequest(w.dir, os.homedir())
    expect(await drainReconcileRequestsAsync(w.dir), 'the home folder is refused').toBe(0)
  })
})
