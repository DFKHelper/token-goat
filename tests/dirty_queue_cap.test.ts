// The dirty queue is bounded while the worker is stopped. Past DIRTY_QUEUE_MAX_BYTES an append compacts the file by renaming it aside as a drain claim, dropping repeated paths, and, when it is still over the cap, swapping each project's entries for one reconcile request. A path is never lost: it stays in the live queue, in a claimed file the drain recovers, or inside a reconcile request. Provenance: HAND-DERIVED. The sizes come from the cap constant; the interleavings (a writer after the claim, a failed write after the claim) are forced by a pass-through `node:fs` that acts at the moment of the claim rename.
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as NodeFsModule from 'node:fs'

type NodeFs = typeof NodeFsModule

const hook = vi.hoisted(() => ({ queuePath: '', afterClaim: null as null | (() => void), failLiveOpen: false, claimed: false, claims: 0, steal: false, stolen: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<NodeFs>()
  const renameSync = (from: Parameters<NodeFs['renameSync']>[0], to: Parameters<NodeFs['renameSync']>[1]): void => {
    actual.renameSync(from, to)
    if (String(from) === hook.queuePath && String(to).includes('alt-compact')) hook.claims++
    if (String(from) === hook.queuePath) {
      hook.claimed = true
      const run = hook.afterClaim
      hook.afterClaim = null
      run?.()
    }
  }
  const openSync = (file: Parameters<NodeFs['openSync']>[0], ...rest: unknown[]): number => {
    if (hook.failLiveOpen && hook.claimed && String(file) === hook.queuePath) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' })
    const fd = (actual.openSync as (...a: unknown[]) => number)(file, ...rest)
    if (hook.steal && hook.claimed && String(file) === hook.queuePath) actual.renameSync(hook.queuePath, `${hook.queuePath}.draining.stolen-${hook.stolen++}`)
    return fd
  }
  return { ...actual, default: { ...actual, renameSync, openSync }, renameSync, openSync }
})

const fs = await vi.importActual<NodeFs>('node:fs')
const { DIRTY_QUEUE_MAX_BYTES, appendDirtyQueuePaths, dirtyQueuePathFor, getDirtyPathsFor, listDrainingFiles, parseDirtyQueueLines, parseReconcileRequests, reconcileRequestPathFor } = await import('../src/dirty_queue.js')
const { drainOnce } = await import('../src/worker.js')
const { closeAllDbs } = await import('../src/db.js')
const { recordIndexedRoot } = await import('../src/indexed_roots.js')
const { normalizePath } = await import('../src/paths.js')

let tmp = ''
let dir = ''

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dqcap-'))
  dir = path.join(tmp, 'data')
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  hook.queuePath = dirtyQueuePathFor(dir)
  hook.afterClaim = null
  hook.failLiveOpen = false
  hook.claimed = false
  hook.claims = 0
  hook.steal = false
  hook.stolen = 0
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function queueBytes(): number {
  return fs.existsSync(hook.queuePath) ? fs.statSync(hook.queuePath).size : 0
}

/** Every distinct path still reachable: the live queue plus each claimed file the drain recovers. */
function reachable(): Set<string> {
  const out = new Set<string>(getDirtyPathsFor(dir))
  for (const file of listDrainingFiles(hook.queuePath)) for (const p of parseDirtyQueueLines(fs.readFileSync(file, 'utf8'))) out.add(p)
  return out
}

/** A queue of `distinct` paths repeated until it is past the cap. */
function fillWithRepeats(distinct: string[]): void {
  const block = distinct.map((p) => `${p}\n`).join('')
  fs.writeFileSync(hook.queuePath, block.repeat(Math.ceil((DIRTY_QUEUE_MAX_BYTES * 1.2) / block.length)))
}

describe('a dirty queue past its byte cap', () => {
  it('drops repeated paths under a claim and keeps every distinct one', () => {
    const distinct = Array.from({ length: 40 }, (_, i) => `/proj/src/file_${i}.ts`)
    fillWithRepeats(distinct)
    expect(queueBytes(), 'calibration: the queue starts past the cap').toBeGreaterThan(DIRTY_QUEUE_MAX_BYTES)

    appendDirtyQueuePaths(dir, ['/proj/src/new.ts'])

    expect(queueBytes()).toBeLessThan(DIRTY_QUEUE_MAX_BYTES)
    expect([...reachable()].sort()).toEqual([...distinct, '/proj/src/new.ts'].sort())
    expect(fs.readFileSync(hook.queuePath, 'utf8').split('\n').filter(Boolean).length, 'repeats are gone').toBeLessThanOrEqual(distinct.length + 1)
  })

  it('leaves a queue under the cap alone: no claim rename on the normal path', () => {
    fs.writeFileSync(hook.queuePath, '/proj/a.ts\n/proj/a.ts\n')
    appendDirtyQueuePaths(dir, ['/proj/b.ts'])
    expect(hook.claimed).toBe(false)
    expect(fs.readFileSync(hook.queuePath, 'utf8')).toBe('/proj/a.ts\n/proj/a.ts\n/proj/b.ts\n')
  })

  it('swaps a still-oversized project for one reconcile request and keeps the paths of no project', () => {
    const root = path.join(tmp, 'proj')
    fs.mkdirSync(path.join(root, '.git'), { recursive: true })
    const inProject = Array.from({ length: 30000 }, (_, i) => `${root.replaceAll('\\', '/')}/src/generated/module_number_${i}.ts`)
    recordIndexedRoot(root, path.join(dir, 'global.db'))
    const stray = '/nowhere-with-a-marker/stray.ts'
    fs.writeFileSync(hook.queuePath, `${stray}\n${inProject.join('\n')}\n`)
    expect(queueBytes(), 'calibration: distinct paths alone are past the cap').toBeGreaterThan(DIRTY_QUEUE_MAX_BYTES)

    appendDirtyQueuePaths(dir, [`${root.replaceAll('\\', '/')}/src/late.ts`])

    expect(queueBytes()).toBeLessThan(DIRTY_QUEUE_MAX_BYTES)
    const requested = parseReconcileRequests(fs.readFileSync(reconcileRequestPathFor(dir), 'utf8')).map((p) => p.replaceAll('\\', '/').toLowerCase())
    expect(requested).toContain(normalizePath(root).toLowerCase())
    expect(reachable().has(stray), 'a path of no project stays queued').toBe(true)
  })

  it('keeps a path appended by a writer that arrives right after the claim', () => {
    const distinct = Array.from({ length: 10 }, (_, i) => `/proj/src/file_${i}.ts`)
    fillWithRepeats(distinct)
    hook.afterClaim = () => {
      fs.appendFileSync(hook.queuePath, '/proj/src/arrived-after-the-claim.ts\n')
    }

    appendDirtyQueuePaths(dir, ['/proj/src/new.ts'])

    expect(hook.claimed, 'calibration: a compaction claim happened').toBe(true)
    expect([...reachable()].sort()).toEqual([...distinct, '/proj/src/arrived-after-the-claim.ts', '/proj/src/new.ts'].sort())
  })

  it('loses no path when the write after the claim fails: the claimed file is left for the drain', () => {
    const distinct = Array.from({ length: 10 }, (_, i) => `/proj/src/file_${i}.ts`)
    fillWithRepeats(distinct)
    hook.failLiveOpen = true

    expect(() => appendDirtyQueuePaths(dir, ['/proj/src/new.ts'])).not.toThrow()

    expect(hook.claimed, 'calibration: a compaction claim happened').toBe(true)
    hook.failLiveOpen = false
    for (const p of distinct) expect(reachable().has(p)).toBe(true)
  })

  it('does not disturb a drain that holds its own claimed file', () => {
    const distinct = Array.from({ length: 10 }, (_, i) => `/proj/src/file_${i}.ts`)
    const draining = `${hook.queuePath}.draining`
    fs.writeFileSync(draining, '/proj/src/in-flight.ts\n')
    fillWithRepeats(distinct)

    appendDirtyQueuePaths(dir, ['/proj/src/new.ts'])

    expect(fs.readFileSync(draining, 'utf8')).toBe('/proj/src/in-flight.ts\n')
    expect(queueBytes()).toBeLessThan(DIRTY_QUEUE_MAX_BYTES)
  })

  it('drains every distinct path after a compaction through the real drain', () => {
    const distinct = Array.from({ length: 12 }, (_, i) => path.join(tmp, `gone_${i}.ts`).replaceAll('\\', '/'))
    fillWithRepeats(distinct)
    appendDirtyQueuePaths(dir, [path.join(tmp, 'gone_new.ts').replaceAll('\\', '/')])

    const removed: string[] = []
    drainOnce(dir, () => true, (p) => removed.push(p))

    expect(removed.sort()).toEqual([...distinct, path.join(tmp, 'gone_new.ts').replaceAll('\\', '/')].sort())
  })

  it('compacts once, not on every append, when nothing can shrink the queue', () => {
    const distinct = Array.from({ length: Math.floor((DIRTY_QUEUE_MAX_BYTES - 300) / '/nowhere/a/f00000000.ts\n'.length) }, (_, i) => `/nowhere/a/f${String(i).padStart(8, '0')}.ts`)
    fs.writeFileSync(hook.queuePath, `${distinct.join('\n')}\n`)
    expect(queueBytes(), 'calibration: just under the cap').toBeLessThan(DIRTY_QUEUE_MAX_BYTES)
    const added: string[] = []
    for (let i = 0; i < 50; i++) {
      added.push(`/nowhere/b/late_${String(i).padStart(4, '0')}.ts`)
      appendDirtyQueuePaths(dir, [added[i] as string])
    }
    expect(queueBytes(), 'calibration: the queue crossed the cap').toBeGreaterThan(DIRTY_QUEUE_MAX_BYTES)
    expect(hook.claims, 'compaction claims over 50 appends').toBeLessThanOrEqual(2)
    expect(reachable().size).toBe(distinct.length + added.length)
  })

  it('shrinks to half the cap, not just under the cap, when a project can be replaced', () => {
    const root = path.join(tmp, 'proj')
    fs.mkdirSync(path.join(root, '.git'), { recursive: true })
    recordIndexedRoot(root, path.join(dir, 'global.db'))
    const base = root.replaceAll('\\', '/')
    const lineBytes = `${base}/s/m0000000.ts\n`.length
    const count = Math.floor((DIRTY_QUEUE_MAX_BYTES * 0.8) / lineBytes)
    const repeats = Math.ceil((DIRTY_QUEUE_MAX_BYTES * 1.05 - count * lineBytes) / lineBytes)
    const inProject = Array.from({ length: count }, (_, i) => `${base}/s/m${String(i).padStart(7, '0')}.ts`)
    fs.writeFileSync(hook.queuePath, `${inProject.join('\n')}\n${inProject.slice(0, repeats).join('\n')}\n`)
    expect(queueBytes(), 'calibration: past the cap by repeats only').toBeGreaterThan(DIRTY_QUEUE_MAX_BYTES)

    appendDirtyQueuePaths(dir, [`${base}/s/late.ts`])

    expect(queueBytes()).toBeLessThanOrEqual(DIRTY_QUEUE_MAX_BYTES / 2)
    const requested = parseReconcileRequests(fs.readFileSync(reconcileRequestPathFor(dir), 'utf8')).map((p) => p.replaceAll('\\', '/').toLowerCase())
    expect(requested).toContain(normalizePath(base).toLowerCase())
  })

  it('keeps every path of a repository the sweep would drop, and some paths of one it accepts', () => {
    const base = path.join(tmp, 'unindexed').replaceAll('\\', '/')
    fs.mkdirSync(path.join(tmp, 'unindexed', '.git'), { recursive: true })
    const paths = Array.from({ length: 30000 }, (_, i) => `${base}/src/generated/module_number_${i}.ts`)
    fs.writeFileSync(hook.queuePath, `${paths.join('\n')}\n`)

    appendDirtyQueuePaths(dir, [`${base}/src/late.ts`])

    expect(fs.existsSync(reconcileRequestPathFor(dir)), 'no request for a root the sweep drops').toBe(false)
    const stillQueued = reachable()
    expect(paths.filter((p) => !stillQueued.has(p)), 'paths lost').toEqual([])

    fs.rmSync(path.join(dir, 'queue', 'dirty.compacted-size'), { force: true })
    const accepted = path.join(tmp, 'indexed').replaceAll('\\', '/')
    fs.mkdirSync(path.join(tmp, 'indexed', '.git'), { recursive: true })
    recordIndexedRoot(path.join(tmp, 'indexed'), path.join(dir, 'global.db'))
    fs.writeFileSync(hook.queuePath, `${Array.from({ length: 30000 }, (_, i) => `${accepted}/src/generated/module_number_${i}.ts`).join('\n')}\n`)

    appendDirtyQueuePaths(dir, [`${accepted}/src/late.ts`])

    const kept = [...reachable()].filter((p) => p.startsWith(accepted))
    expect(kept.length, 'a replaced project still queues the paths that fit').toBeGreaterThan(0)
    expect(queueBytes()).toBeLessThanOrEqual(DIRTY_QUEUE_MAX_BYTES / 2)
  })

  it('keeps the claimed file when a kept path never reached the live queue', () => {
    const distinct = Array.from({ length: 10 }, (_, i) => `/proj/src/file_${i}.ts`)
    fillWithRepeats(distinct)
    hook.steal = true

    appendDirtyQueuePaths(dir, ['/proj/src/new.ts'])

    expect(hook.claimed, 'calibration: a compaction claim happened').toBe(true)
    expect(hook.stolen, 'calibration: the live append was refused').toBeGreaterThan(0)
    const claimedFiles = fs.readdirSync(path.dirname(hook.queuePath)).filter((f) => f.includes('alt-compact'))
    expect(claimedFiles.length, 'the claimed file stays for the drain').toBe(1)
    for (const p of distinct) expect(reachable().has(p)).toBe(true)
  })
})
