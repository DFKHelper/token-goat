/** The drift sweep must leave a file under `worker.blocked_roots` alone: the worker drops such a path, so queueing it reported the same files as changed at every session start and never settled. A file outside the excluded folder, such as a sibling whose name starts with the same letters, is still swept. Provenance: HAND-DERIVED. The expectations follow from the boundary rule isUnderBlockedRoot documents in src/util.ts (a root of `foo` does not match `foo-bar`) and from the worker dropping a blocked path before any existence check (src/worker.ts, the `isUnderBlockedRoot(p, blockedRoots)` line in the drain loop). */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { invalidateConfigCache, loadPersistedConfig, saveConfig } from '../src/config.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { reconcileProjectWith } from '../src/reconcile.js'
import { resolveIndexPath } from '../src/paths.js'
import { indexableDir } from './helpers/temp-config.js'

let restore: (() => void) | null = null

afterEach(() => {
  closeAllDbs()
  restore?.()
  restore = null
})

function excludeInConfig(roots: string[]): void {
  const cfg = loadPersistedConfig()
  const before = cfg.worker.blocked_roots
  cfg.worker.blocked_roots = roots
  saveConfig(cfg)
  invalidateConfigCache()
  restore = () => {
    const back = loadPersistedConfig()
    back.worker.blocked_roots = before
    saveConfig(back)
    invalidateConfigCache()
  }
}

function project(): { dir: string; dbPath: string; put: (rel: string) => string } {
  const dir = indexableDir()
  const dbPath = path.join(indexableDir(), 'global.db')
  const put = (rel: string): string => {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, `export const v = ${rel.length}\n`)
    return resolveIndexPath(rel, dir)
  }
  return { dir, dbPath, put }
}

describe('reconcile sweep leaves excluded folders out', () => {
  it('does not add a file of an excluded folder, and still adds a sibling whose name starts with the same letters', () => {
    const { dir, dbPath, put } = project()
    const inside = put('vendor/a.ts')
    const sibling = put('vendor-extra/b.ts')
    const plain = put('src/c.ts')
    excludeInConfig([path.join(dir, 'vendor')])

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [inside, sibling, plain], timedOut: false })

    expect(result.added).not.toContain(inside)
    expect(result.added).toContain(sibling)
    expect(result.added).toContain(plain)
  })

  it.runIf(process.platform === 'win32')('matches the excluded folder in another letter case', () => {
    const { dir, dbPath, put } = project()
    const inside = put('vendor/a.ts')
    excludeInConfig([path.join(dir, 'VENDOR').toUpperCase()])

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [inside], timedOut: false })

    expect(result.added).not.toContain(inside)
  })

  it('does not report an indexed file of an excluded folder as removed or changed, whether the file is gone or edited', () => {
    const { dir, dbPath, put } = project()
    const gone = put('vendor/gone.ts')
    const edited = put('vendor/edited.ts')
    indexFileSync(gone, dbPath)
    indexFileSync(edited, dbPath)
    excludeInConfig([path.join(dir, 'vendor')])
    fs.rmSync(gone)
    fs.writeFileSync(edited, 'export const edited = "different bytes now"\n')
    const future = new Date(Date.now() + 60_000)
    fs.utimesSync(edited, future, future)

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [edited], timedOut: false })

    expect(result.removed).toEqual([])
    expect(result.changed).toEqual([])
  })

  it('still reports a deleted indexed file outside the excluded folder', () => {
    const { dir, dbPath, put } = project()
    const gone = put('src/gone.ts')
    indexFileSync(gone, dbPath)
    excludeInConfig([path.join(dir, 'vendor')])
    fs.rmSync(gone)

    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, { files: [], timedOut: false })

    expect(result.removed.map((p) => path.basename(p))).toEqual(['gone.ts'])
  })
})
