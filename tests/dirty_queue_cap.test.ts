// The dirty queue is bounded while the worker is stopped. Past DIRTY_QUEUE_MAX_BYTES an append compacts the file by renaming it aside as a drain claim, dropping repeated paths, and, when it is still over the cap, swapping each project's entries for one reconcile request. A path is never lost: it stays in the live queue, in a claimed file the drain recovers, or inside a reconcile request. Provenance: HAND-DERIVED. The sizes come from the cap constant; the interleavings (a writer after the claim, a failed write after the claim) are forced by a pass-through `node:fs` that acts at the moment of the claim rename.
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as NodeFsModule from 'node:fs'

type NodeFs = typeof NodeFsModule

const hook = vi.hoisted(() => ({ queuePath: '', afterClaim: null as null | (() => void), failLiveOpen: false, claimed: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<NodeFs>()
  const renameSync = (from: Parameters<NodeFs['renameSync']>[0], to: Parameters<NodeFs['renameSync']>[1]): void => {
    actual.renameSync(from, to)
    if (String(from) === hook.queuePath) {
      hook.claimed = true
      const run = hook.afterClaim
      hook.afterClaim = null
      run?.()
    }
  }
  const openSync = (file: Parameters<NodeFs['openSync']>[0], ...rest: unknown[]): number => {
    if (hook.failLiveOpen && hook.claimed && String(file) === hook.queuePath) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' })
    return (actual.openSync as (...a: unknown[]) => number)(file, ...rest)
  }
  return { ...actual, default: { ...actual, renameSync, openSync }, renameSync, openSync }
})

const fs = await vi.importActual<NodeFs>('node:fs')
const { DIRTY_QUEUE_MAX_BYTES, appendDirtyQueuePaths, dirtyQueuePathFor, getDirtyPathsFor, listDrainingFiles, parseDirtyQueueLines, parseReconcileRequests, reconcileRequestPathFor } = await import('../src/dirty_queue.js')
const { drainOnce } = await import('../src/worker.js')
const { closeAllDbs } = await import('../src/db.js')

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
    const stray = '/nowhere-with-a-marker/stray.ts'
    fs.writeFileSync(hook.queuePath, `${stray}\n${inProject.join('\n')}\n`)
    expect(queueBytes(), 'calibration: distinct paths alone are past the cap').toBeGreaterThan(DIRTY_QUEUE_MAX_BYTES)

    appendDirtyQueuePaths(dir, [`${root.replaceAll('\\', '/')}/src/late.ts`])

    expect(queueBytes()).toBeLessThan(DIRTY_QUEUE_MAX_BYTES)
    const requested = parseReconcileRequests(fs.readFileSync(reconcileRequestPathFor(dir), 'utf8')).map((p) => p.replaceAll('\\', '/').toLowerCase())
    expect(requested).toContain(root.replaceAll('\\', '/').toLowerCase())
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
})
