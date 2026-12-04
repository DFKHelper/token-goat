/** An equal mtime proves a file unchanged only when it is at least 2 s older than the row's indexed_at (TIMESTAMP_TICK_SEC in src/reconcile.ts::mtimeProvesUnchanged); a file stamped within that tick of it, or after it, is verified by content (git's racy-clean rule, Documentation/technical/racy-git.txt at tag v2.43.0, which stops at same-or-newer; the extra tick is this code's own). Provenance of every mtime below: HAND-DERIVED. FUTURE (4000000000 s, year 2096) is not older than any indexed_at a real run writes, OLD (1000000000 s, year 2001) is older than all of them, and `utimes` sets them, so no test reads a clock. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { resolveIndexPath } from '../src/paths.js'
import type * as FingerprintModule from '../src/fingerprint.js'
import { reconcileProject } from '../src/reconcile.js'
import { runTeardown } from './helpers/strict_teardown.js'

const hashed = vi.hoisted(() => ({ calls: 0 }))
vi.mock('../src/fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof FingerprintModule>()
  return {
    ...actual,
    fingerprintFile: (filePath: string) => {
      hashed.calls++
      return actual.fingerprintFile(filePath)
    },
  }
})

const rewrite = vi.hoisted(() => ({ name: null as string | null, content: '', mtimeSec: 0 }))
// Provenance: HAND-DERIVED the wrapper rewrites the armed file to its second version, with an mtime 10 s older than the first, straight after the first read of it returns, which is the window between indexFileSync's read and its stat.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    const result = (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
    if (rewrite.name !== null && path.basename(String(p)) === rewrite.name) {
      rewrite.name = null
      actual.writeFileSync(String(p), rewrite.content)
      actual.utimesSync(String(p), rewrite.mtimeSec, rewrite.mtimeSec)
    }
    return result
  }) as typeof actual.readFileSync
  return { ...actual, readFileSync, default: { ...actual, readFileSync } }
})

const FUTURE = 4_000_000_000
const OLD = 1_000_000_000
const BEFORE = 'export const value = 1\n'
const AFTER = 'export const value = 2\n'

let projectDir: string
let dbPath: string

function git(...args: string[]): void {
  spawnSync('git', args, { cwd: projectDir, encoding: 'utf-8' })
}

/** Writes `name`, stamps it, and indexes it, so the row records that mtime. */
function indexWith(name: string, content: string, mtimeSec: number): void {
  const file = path.join(projectDir, name)
  fs.writeFileSync(file, content)
  fs.utimesSync(file, mtimeSec, mtimeSec)
  indexFileSync(resolveIndexPath(name, projectDir), dbPath)
}

/** Rewrites `name` in place and restores the mtime the row recorded, as an edit inside one timestamp tick of indexing leaves it. */
function rewriteKeepingMtime(name: string, content: string, mtimeSec: number): void {
  const file = path.join(projectDir, name)
  fs.writeFileSync(file, content)
  fs.utimesSync(file, mtimeSec, mtimeSec)
}

/** Sets the time `name`'s row says it was indexed at, so a row can sit exactly `n` seconds after its mtime without a clock. */
function stampIndexedAt(name: string, indexedAtSec: number): void {
  getDb(dbPath).prepare('UPDATE files SET indexed_at = ? WHERE path LIKE ?').run(indexedAtSec, `%/${name}`)
}

/** One dry sweep at a 0 ms budget, so no clock decides the outcome: the progress guarantee examines exactly one file, which is `target`. A tracked target is the first path `git ls-files` lists (the seed file is named to sort last), checked here because a row that asserts a file was not hashed would pass without ever examining it; an untracked target is the only row the deletion pass has, and that pass examines its first row whatever the budget. */
function sweep(target: string): ReturnType<typeof reconcileProject> {
  const listed = (spawnSync('git', ['ls-files'], { cwd: projectDir, encoding: 'utf-8' }).stdout ?? '').split('\n').filter((line) => line !== '')
  if (listed.includes(target)) expect(listed[0], 'the target is not first in the scan order, so a 0 ms sweep would never examine it').toBe(target)
  hashed.calls = 0
  return reconcileProject({ cwd: projectDir, dbPath, budgetMs: 0, dryRun: true })
}

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reconcile-racy-'))
  dbPath = path.join(os.tmpdir(), `tg-reconcile-racy-db-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  git('init')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 'T')
  fs.writeFileSync(path.join(projectDir, 'zz_seed.ts'), 'export const seed = 0\n')
  git('add', '-A')
  git('commit', '-m', 'init')
})

afterEach(() => {
  runTeardown([
    () => vi.restoreAllMocks(),
    () => { rewrite.name = null },
    () => getDb(dbPath).close(),
    () => fs.rmSync(projectDir, { recursive: true, force: true }),
    () => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true })
    },
  ])
})

describe('reconcileProject racy-clean mtime gate', () => {
  it('reports a tracked file whose content changed under the mtime its row recorded, when that mtime is not older than the index time', () => {
    indexWith('racy.ts', BEFORE, FUTURE)
    git('add', '-A')
    rewriteKeepingMtime('racy.ts', AFTER, FUTURE)

    const result = sweep('racy.ts')

    expect(result.changed.map((p) => path.basename(p))).toContain('racy.ts')
  })

  it('does not hash a tracked file whose mtime is unchanged and older than the index time', () => {
    indexWith('calm.ts', BEFORE, OLD)
    git('add', '-A')

    const result = sweep('calm.ts')

    expect(result.changed.map((p) => path.basename(p))).not.toContain('calm.ts')
    expect(hashed.calls, 'an unambiguous file was hashed; the cheap gate no longer skips it').toBe(0)
  })

  it('hashes an ambiguous tracked file whose bytes did not change, and does not call it a moved timestamp', () => {
    indexWith('same.ts', BEFORE, FUTURE)
    git('add', '-A')

    const result = sweep('same.ts')

    expect(result.changed.map((p) => path.basename(p))).not.toContain('same.ts')
    expect(result.mtimeOnly).toBe(0)
    expect(hashed.calls).toBe(1)
  })

  it('reports a changed file whose mtime is one second older than its index time, inside one timestamp tick', () => {
    indexWith('tick.ts', BEFORE, OLD)
    git('add', '-A')
    stampIndexedAt('tick.ts', OLD + 1)
    rewriteKeepingMtime('tick.ts', AFTER, OLD)

    const result = sweep('tick.ts')

    expect(result.changed.map((p) => path.basename(p))).toContain('tick.ts')
  })

  it('does not hash a file whose mtime is a full timestamp tick older than its index time', () => {
    indexWith('edge.ts', BEFORE, OLD)
    git('add', '-A')
    stampIndexedAt('edge.ts', OLD + 2)

    const result = sweep('edge.ts')

    expect(result.changed.map((p) => path.basename(p))).not.toContain('edge.ts')
    expect(hashed.calls, 'a file a full tick older than its index time was hashed').toBe(0)
  })

  it('reports an untracked indexed file changed under an ambiguous mtime', () => {
    indexWith('loose.ts', BEFORE, FUTURE)
    rewriteKeepingMtime('loose.ts', AFTER, FUTURE)

    const result = sweep('loose.ts')

    expect(result.changed.map((p) => path.basename(p))).toContain('loose.ts')
  })

  it('does not hash an untracked indexed file whose mtime is unchanged and older than the index time', () => {
    indexWith('loose.ts', BEFORE, OLD)

    const result = sweep('loose.ts')

    expect(result.changed.map((p) => path.basename(p))).not.toContain('loose.ts')
    expect(hashed.calls, 'an unambiguous untracked file was hashed').toBe(0)
  })

  it('reports a file rewritten between indexFileSync reading it and stamping it, when the rewrite left an older mtime', () => {
    // HAND-DERIVED: first version mtime OLD, second version mtime OLD - 10, written inside indexFileSync's read-to-stat window.
    fs.writeFileSync(path.join(projectDir, 'raced_read.ts'), BEFORE)
    fs.utimesSync(path.join(projectDir, 'raced_read.ts'), OLD, OLD)
    git('add', '-A')
    rewrite.name = 'raced_read.ts'
    rewrite.content = AFTER
    rewrite.mtimeSec = OLD - 10

    indexFileSync(resolveIndexPath('raced_read.ts', projectDir), dbPath)

    const result = sweep('raced_read.ts')

    expect(result.changed.map((p) => path.basename(p))).toContain('raced_read.ts')
  })
})
