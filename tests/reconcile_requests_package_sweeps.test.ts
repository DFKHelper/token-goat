// Provenance: HAND-DERIVED fixtures (file contents, symbol names); repositories are made by real git, the sweep and queue are production, the clock is the Date.now spy the window tests use.

/** A reconcile request below an unindexed top level sweeps each indexed package once per window, and reaches every package within a few requests. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { appendReconcileRequest, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { querySymbols } from '../src/index_reader.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { SWEEP_MIN_INTERVAL_MS, drainReconcileRequestsAsync } from '../src/reconcile_requests.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { indexableDir } from './helpers/temp-config.js'

const fn = (name: string): string => `export function ${name}(): number {\n  return 1\n}\n`
const clock = { now: 1_800_000_000_000 }
const scratch: string[] = []

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

/** A data folder and a repository whose top level is not indexed and whose packages are each recorded as an indexed root. */
function monorepo(names: string[]): { dir: string; dbPath: string; top: string; pkg: (name: string) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pkgsweep-data-'))
  scratch.push(dir)
  const top = indexableDir()
  scratch.push(top)
  for (const name of names) {
    fs.mkdirSync(path.join(top, 'packages', name), { recursive: true })
    fs.writeFileSync(path.join(top, 'packages', name, 'package.json'), '{"name":"p"}\n')
    fs.writeFileSync(path.join(top, 'packages', name, 'old.ts'), fn(`old${name}Sym`))
  }
  git(top, 'init', '-q')
  git(top, 'add', '-A')
  git(top, 'commit', '-qm', 'init')
  const dbPath = path.join(dir, 'global.db')
  const pkg = (name: string): string => path.join(top, 'packages', name)
  for (const name of names) recordIndexedRoot(pkg(name), dbPath)
  return { dir, dbPath, top, pkg }
}

function queued(dir: string): string {
  const live = reconcileRequestPathFor(dir)
  return fs.existsSync(live) ? fs.readFileSync(live, 'utf8').trim() : ''
}

async function settle(dir: string): Promise<void> {
  for (let cycle = 0; cycle < 8 && drainOnce(dir) > 0; cycle++) { /* index what the queue names */ }
  await pendingEmbeddings()
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await pendingEmbeddings()
  closeAllDbs()
  for (const p of scratch.splice(0)) fs.rmSync(p, { recursive: true, force: true })
})

describe('two indexed packages under a top level that was not indexed', () => {
  it('sweeps each package once more and ends with an empty queue', async () => {
    const m = monorepo(['a', 'b'])
    appendReconcileRequest(m.dir, m.pkg('a'))
    expect(await drainReconcileRequestsAsync(m.dir), 'package a is swept').toBe(1)
    clock.now += 1000
    appendReconcileRequest(m.dir, m.top)
    expect(await drainReconcileRequestsAsync(m.dir), 'only b is out of its window').toBe(1)
    // A's window ends while B's is still open: the request that goes back must name A alone.
    clock.now += SWEEP_MIN_INTERVAL_MS - 1000
    expect(await drainReconcileRequestsAsync(m.dir), 'a is swept once when its window ends').toBe(1)
    expect(queued(m.dir), 'nothing goes back to the queue').toBe('')
    for (let step = 0; step < 3; step++) {
      clock.now += SWEEP_MIN_INTERVAL_MS
      expect(await drainReconcileRequestsAsync(m.dir), `no further sweep after window ${step + 1}`).toBe(0)
    }
    expect(queued(m.dir)).toBe('')
  })

  it('sweeps only the package a request names', async () => {
    const m = monorepo(['a', 'b'])
    fs.writeFileSync(path.join(m.pkg('b'), 'fresh.ts'), fn('freshBSym'))
    appendReconcileRequest(m.dir, m.pkg('a'))
    expect(await drainReconcileRequestsAsync(m.dir), 'only a is swept').toBe(1)
    await settle(m.dir)
    expect(querySymbols({ name: 'freshBSym' }, m.dbPath), 'b was not named').toHaveLength(0)
  })

  it('sweeps the second package of two requests in one drain', async () => {
    const m = monorepo(['a', 'b'])
    appendReconcileRequest(m.dir, m.pkg('a'))
    appendReconcileRequest(m.dir, m.pkg('b'))
    expect(await drainReconcileRequestsAsync(m.dir), 'each package is swept once').toBe(2)
  })

  it('sweeps the packages not swept lately before the one that was', async () => {
    const m = monorepo(['a', 'b', 'c', 'd', 'e'])
    appendReconcileRequest(m.dir, m.pkg('a'))
    expect(await drainReconcileRequestsAsync(m.dir)).toBe(1)
    clock.now += 1000
    fs.writeFileSync(path.join(m.pkg('e'), 'fresh.ts'), fn('freshESym'))
    appendReconcileRequest(m.dir, m.top)
    expect(await drainReconcileRequestsAsync(m.dir), 'b to e are swept, a is in its window').toBe(4)
    await settle(m.dir)
    expect(querySymbols({ name: 'freshESym' }, m.dbPath), 'the fifth package is reached').toHaveLength(1)
  })

  it('reaches six packages within two requests', async () => {
    const m = monorepo(['a', 'b', 'c', 'd', 'e', 'f'])
    appendReconcileRequest(m.dir, m.top)
    expect(await drainReconcileRequestsAsync(m.dir), 'the first drain is bounded').toBe(4)
    expect(await drainReconcileRequestsAsync(m.dir), 'the folders it left come back as their own requests').toBe(2)
    expect(await drainReconcileRequestsAsync(m.dir), 'then nothing is left').toBe(0)
    expect(queued(m.dir)).toBe('')
  })
})
