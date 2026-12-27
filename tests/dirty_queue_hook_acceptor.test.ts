// Provenance: HAND-DERIVED. The repositories and paths are written here; the queue, the compaction, the root check and the index are the production ones, and only the cap size is lowered through the module's own override. The module graph is loaded fresh without reconcile_requests.ts, which is what a hook process has: only the worker loads that module and installs its root check.
/** A hook process compacting the dirty queue must not trade the paths of a git repository nobody indexed on purpose for a reconcile request the worker drops: those paths stay queued. A repository indexed on purpose is still replaced, so the bound holds for it. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const scratch: string[] = []

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8' })
  expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0)
}

function repoWithFiles(count: number): { repo: string; files: string[] } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-acceptor-repo-'))
  scratch.push(repo)
  git(repo, 'init', '-q')
  const files: string[] = []
  for (let i = 0; i < count; i++) {
    const file = path.join(repo, `a_module_with_a_rather_long_file_name_${String(i).padStart(3, '0')}.ts`).replace(/\\/g, '/')
    fs.writeFileSync(file, `export const v${i} = ${i}\n`)
    files.push(file)
  }
  return { repo, files }
}

/** The hook's module graph: dirty_queue and indexed_roots, never reconcile_requests. */
async function hookGraph() {
  vi.resetModules()
  const queue = await import('../src/dirty_queue.js')
  const roots = await import('../src/indexed_roots.js')
  const db = await import('../src/db.js')
  return { queue, roots, db }
}

describe('dirty queue compaction in a process that never loaded the worker module', () => {
  it('keeps the paths of a git repository that was not indexed on purpose, and writes no reconcile request', async () => {
    const { repo, files } = repoWithFiles(40)
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-acceptor-data-'))
    scratch.push(data)
    const { queue, db } = await hookGraph()
    try {
      const bytes = files.reduce((n, f) => n + Buffer.byteLength(f) + 8, 0)
      queue.dirtyQueueCap.bytes = Math.floor(bytes * 0.6)
      queue.appendDirtyQueuePaths(data, files)
      const kept = queue.getDirtyPathsFor(data)
      expect(fs.existsSync(queue.reconcileRequestPathFor(data)), `no request may stand in for the paths of ${repo}`).toBe(false)
      expect(kept.length, 'every path of the unindexed repository stays queued').toBe(files.length)
    } finally {
      queue.dirtyQueueCap.bytes = queue.DIRTY_QUEUE_MAX_BYTES
      db.closeAllDbs()
    }
  })

  it('at the bound, those paths stay queued past the cap and an append that grew the queue by less than half the cap does not compact again', async () => {
    const { files } = repoWithFiles(40)
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-acceptor-data-'))
    scratch.push(data)
    const { queue, db } = await hookGraph()
    try {
      const bytes = files.reduce((n, f) => n + Buffer.byteLength(f) + 8, 0)
      queue.dirtyQueueCap.bytes = Math.floor(bytes * 0.6)
      queue.appendDirtyQueuePaths(data, files)
      const sizeAfterFirst = fs.statSync(queue.dirtyQueuePathFor(data)).size
      expect(sizeAfterFirst, 'the unreplaceable paths leave the queue past the cap').toBeGreaterThan(queue.dirtyQueueCap.bytes)
      queue.appendDirtyQueuePaths(data, [files[0]!.replace('.ts', '_again.ts')])
      expect(queue.getDirtyPathsFor(data).length, 'the queue keeps every path and gains the new one').toBe(files.length + 1)
      expect(fs.existsSync(queue.reconcileRequestPathFor(data))).toBe(false)
    } finally {
      queue.dirtyQueueCap.bytes = queue.DIRTY_QUEUE_MAX_BYTES
      db.closeAllDbs()
    }
  })

  it('still replaces the paths of a repository indexed on purpose by one reconcile request, so the queue shrinks', async () => {
    const { repo, files } = repoWithFiles(40)
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-acceptor-data-'))
    scratch.push(data)
    const { queue, roots, db } = await hookGraph()
    try {
      roots.recordIndexedRoot(repo, path.join(data, 'global.db'))
      const bytes = files.reduce((n, f) => n + Buffer.byteLength(f) + 8, 0)
      queue.dirtyQueueCap.bytes = Math.floor(bytes * 0.6)
      queue.appendDirtyQueuePaths(data, files)
      expect(fs.existsSync(queue.reconcileRequestPathFor(data)), 'a request records the indexed repository').toBe(true)
      expect(queue.getDirtyPathsFor(data).length, 'the queue shrank').toBeLessThan(files.length)
    } finally {
      queue.dirtyQueueCap.bytes = queue.DIRTY_QUEUE_MAX_BYTES
      db.closeAllDbs()
    }
  })
})
