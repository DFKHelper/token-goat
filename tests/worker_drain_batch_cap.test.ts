/** A drain cycle processes at most a fixed number of queued paths, so a 2,700-path queue is no longer one synchronous batch. FORMAT-DERIVED: the cap and the requeue of the remainder are this repo's own design (worker.ts drainOnce stage (b)); the path names are synthetic and the remove callback is the injected seam, so this proves the bound and the no-loss contract, not the native tree-sitter memory figure, which was measured with mem_probe runs. Pins that one drain call never hands more than the cap to processDirtyBatch, and that repeated calls drain every queued path exactly once with nothing lost. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { drainOnce } from '../src/worker.js'

const dirs: string[] = []

function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      // best-effort
    }
  }
})

describe('one drain cycle hands the worker a bounded batch of the queue', () => {
  it('processes at most 100 queued paths per call, requeues the rest, and loses none', () => {
    const dir = scratch('tg-drain-cap-')
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    // Paths never created on disk: the drain treats each as a deletion and reports it through the remove callback, so the test observes every path handed to the drain without a parser in the loop.
    const names = Array.from({ length: 250 }, (_, i) => path.join(dir, `gone_${i}.ts`))
    fs.writeFileSync(queuePath, `${names.join('\n')}\n`)

    const removed: string[] = []
    const removeRecorder = (absPath: string): void => {
      removed.push(absPath)
    }

    drainOnce(dir, undefined, removeRecorder)
    const firstCycleHandled = removed.length
    expect(firstCycleHandled, 'one drain cycle handed more queued paths to processing than its cap').toBeLessThanOrEqual(100)

    const remainder = fs.readFileSync(queuePath, 'utf8').split('\n').filter((l) => l.length > 0)
    expect(remainder.length, 'paths beyond the cap were not returned to the live queue').toBe(250 - firstCycleHandled)

    for (let cycle = 0; cycle < 10 && removed.length < names.length; cycle++) drainOnce(dir, undefined, removeRecorder)

    expect([...removed].sort(), 'queued paths were lost or processed twice across cycles').toEqual([...names].sort())
  })
})

describe('a recovered draining file is bounded per drain cycle too', () => {
  it('takes three cycles of at most 100 for 250 recovered paths, and loses none', () => {
    const dir = scratch('tg-drain-cap-a-')
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    const names = Array.from({ length: 250 }, (_, i) => path.join(dir, `stale_${i}.ts`))
    fs.writeFileSync(`${queuePath}.draining`, `${names.join('\n')}\n`)

    const removed: string[] = []
    const removeRecorder = (absPath: string): void => {
      removed.push(absPath)
    }

    const perCycle: number[] = []
    for (let cycle = 0; cycle < 10 && removed.length < names.length; cycle++) {
      const before = removed.length
      drainOnce(dir, undefined, removeRecorder)
      perCycle.push(removed.length - before)
    }

    expect(perCycle, 'a drain cycle handed more recovered paths to processing than its cap').toEqual([100, 100, 50])
    expect([...removed].sort(), 'recovered paths were lost or processed twice across cycles').toEqual([...names].sort())
  })

  it('keeps the recovered file when the paths past the cap cannot be appended to the live queue', () => {
    const dir = scratch('tg-drain-cap-a-fail-')
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    // A directory at the live queue path makes every append to it fail.
    fs.mkdirSync(queuePath)
    const names = Array.from({ length: 250 }, (_, i) => path.join(dir, `kept_${i}.ts`))
    fs.writeFileSync(`${queuePath}.draining`, `${names.join('\n')}\n`)

    const removed: string[] = []
    drainOnce(dir, undefined, (absPath: string) => {
      removed.push(absPath)
    })

    expect(removed.length, 'a drain cycle handed more recovered paths to processing than its cap').toBeLessThanOrEqual(100)
    const draining = `${queuePath}.draining`
    expect(fs.existsSync(draining) && fs.statSync(draining).isFile(), 'the recovered file was cleared although its overflow was never queued').toBe(true)
  })
})
