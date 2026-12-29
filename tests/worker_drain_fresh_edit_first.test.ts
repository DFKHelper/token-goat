// A fresh edit is indexed before the backlog a drain cycle has not reached. Provenance: HAND-DERIVED, the batch size of 100 is the DRAIN_BATCH_MAX_PATHS this repo's worker.ts declares and the counts below come from the fixture sizes, not from the matcher. Before the fix a cycle took the oldest 100 queued paths and put the rest back behind later edits, so an edit made while 20,000 files were queued waited for about 200 cycles, and a path already queued kept its old place when it was edited again.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb, getDb } from '../src/db.js'
import { appendDirtyQueuePaths, dirtyQueuePathFor } from '../src/dirty_queue.js'
import { getFileEntry } from '../src/index_reader.js'
import { resolveIndexPath } from '../src/paths.js'
import { drainOnce } from '../src/worker.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drain-fresh-'))
  dirs.push(dir)
  fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
  return dir
}

/** Paths never created on disk: the drain reports each as a deletion through the remove callback, so the test sees every path it handled, and in which cycle, without a parser in the loop. */
function names(dir: string, count: number, prefix = 'gone'): string[] {
  return Array.from({ length: count }, (_, i) => path.join(dir, `${prefix}_${i}.ts`))
}

function recorder(removed: string[][]): (p: string) => void {
  return (p) => {
    removed[removed.length - 1]!.push(p)
  }
}

function cycle(dir: string, removed: string[][], remove: (p: string) => void): void {
  removed.push([])
  drainOnce(dir, undefined, remove)
}

describe('a fresh edit goes ahead of the backlog', () => {
  it('indexes an edit appended to a 1,000-path queue in the first cycle', () => {
    const dir = scratch()
    const backlog = names(dir, 1000)
    const edit = path.join(dir, 'edited.ts')
    appendDirtyQueuePaths(dir, [...backlog, edit])
    const removed: string[][] = []
    cycle(dir, removed, recorder(removed))
    expect(removed[0]).toContain(edit)
    expect(removed[0]!.length).toBeLessThanOrEqual(100)
  })

  it('indexes a path that was already queued, edited again, in the first cycle', () => {
    const dir = scratch()
    const backlog = names(dir, 1000)
    appendDirtyQueuePaths(dir, backlog)
    // The path sat at the very front of the queue, which is where a first-occurrence dedupe keeps it; here it is the newest at the back, so it is the one the cycle must take first, not twice.
    const reedited = backlog[500]!
    appendDirtyQueuePaths(dir, [reedited])
    const removed: string[][] = []
    cycle(dir, removed, recorder(removed))
    expect(removed[0]!.filter((p) => p === reedited)).toHaveLength(1)
    // A batch runs in queue order, and the re-edited path is the newest line, so it runs last.
    expect(removed[0]!.at(-1)).toBe(reedited)
  })

  it('still indexes every queued path in the end, each once', () => {
    const dir = scratch()
    const backlog = names(dir, 1000)
    appendDirtyQueuePaths(dir, backlog)
    const removed: string[][] = []
    for (let i = 0; i < 12 && removed.flat().length < backlog.length; i += 1) cycle(dir, removed, recorder(removed))
    expect([...removed.flat()].sort()).toEqual([...backlog].sort())
  })

  it('does not starve the backlog while more edits arrive each cycle than a cycle can take', () => {
    const dir = scratch()
    const backlog = names(dir, 1000)
    appendDirtyQueuePaths(dir, backlog)
    const removed: string[][] = []
    const remove = recorder(removed)
    let cycles = 0
    // 120 new paths a cycle is more than the 100 a cycle takes: newest-first alone would never reach the backlog.
    while (!backlog.every((p) => removed.flat().includes(p)) && cycles < 60) {
      appendDirtyQueuePaths(dir, names(dir, 120, `edit${cycles}`))
      cycle(dir, removed, remove)
      cycles += 1
    }
    expect(cycles, 'the backlog was still waiting after 60 cycles of constant edits').toBeLessThan(60)
  })

  it('puts a path whose index failed behind the rest of the queue', () => {
    const dir = scratch()
    const queued = names(dir, 250)
    const failing = queued[0]!
    appendDirtyQueuePaths(dir, queued)
    const removed: string[][] = []
    const remove = (p: string): void => {
      removed[removed.length - 1]!.push(p)
      if (p === failing) throw new Error('remove refused for test')
    }
    cycle(dir, removed, remove)
    expect(removed[0]).toContain(failing)
    cycle(dir, removed, remove)
    // 150 queued paths were still waiting, so the one that failed is not tried again ahead of them.
    expect(removed[1]).not.toContain(failing)
    for (let i = 0; i < 3; i += 1) cycle(dir, removed, remove)
    expect(removed.flat().filter((p) => p === failing).length).toBeGreaterThan(1)
    expect(new Set(removed.flat().filter((p) => p !== failing)).size).toBe(249)
  })

  it('takes a claimed batch a killed worker left behind, whatever its order', () => {
    const dir = scratch()
    const queuePath = dirtyQueuePathFor(dir)
    const leftover = names(dir, 250, 'left')
    fs.writeFileSync(`${queuePath}.draining`, `${leftover.join('\n')}\n`)
    appendDirtyQueuePaths(dir, names(dir, 5, 'late'))
    const removed: string[][] = []
    for (let i = 0; i < 6; i += 1) cycle(dir, removed, recorder(removed))
    expect(new Set(removed.flat())).toEqual(new Set([...leftover, ...names(dir, 5, 'late')]))
  })

  it('indexes a real edit first on the default path, with no injected callback', () => {
    const dir = scratch()
    const files = Array.from({ length: 150 }, (_, i) => path.join(dir, `real_${i}.ts`))
    for (const [i, f] of files.entries()) fs.writeFileSync(f, `export function realFn${i}(): number {\n  return ${i}\n}\n`)
    getDb(path.join(dir, 'global.db'))
    appendDirtyQueuePaths(dir, files)
    const edit = path.join(dir, 'fresh_edit.ts')
    fs.writeFileSync(edit, 'export function freshEdit(): number {\n  return 1\n}\n')
    appendDirtyQueuePaths(dir, [edit])
    drainOnce(dir)
    expect(getFileEntry(resolveIndexPath(edit), path.join(dir, 'global.db'))).not.toBeNull()
    expect(files.filter((f) => getFileEntry(resolveIndexPath(f), path.join(dir, 'global.db')) !== null).length).toBeLessThan(150)
  })
})
