// A drain cycle that only removes deleted paths from the index is a busy cycle, not an idle one. Provenance: HAND-DERIVED, the batch size of 100 is the DRAIN_BATCH_MAX_PATHS declared in src/worker.ts and every count below comes from the fixture sizes. The worker loop sleeps a full poll interval after a cycle that reports 0, so a cycle of deletions reporting 0 left the rest of the queue waiting.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { appendDirtyQueuePaths, dirtyQueuePathFor } from '../src/dirty_queue.js'
import { drainOnce, processDirtyBatch } from '../src/worker.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-drain-removed-'))
  dirs.push(dir)
  fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
  return dir
}

/** Paths never created on disk: the drain reports each as a deletion through the remove callback. */
function gone(dir: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => path.join(dir, `gone_${i}.ts`))
}

describe('a cycle of deletions counts as work', () => {
  it('drainOnce reports the removed paths of a full batch', () => {
    const dir = scratch()
    appendDirtyQueuePaths(dir, gone(dir, 150))
    const removed: string[] = []
    const processed = drainOnce(dir, undefined, (p) => removed.push(p))
    expect(removed).toHaveLength(100)
    expect(processed, 'a batch of 100 deletions looked like an idle cycle').toBe(100)
  })

  it('processDirtyBatch keeps its meaning: the count of indexed files only', () => {
    const dir = scratch()
    const paths = gone(dir, 5)
    const tally = { removed: 0 }
    expect(processDirtyBatch(paths, undefined, () => {}, dir, undefined, undefined, undefined, undefined, tally)).toBe(0)
    expect(tally).toEqual({ removed: 5 })
  })

  it('a path whose removal throws is not counted as removed', () => {
    const dir = scratch()
    const paths = gone(dir, 3)
    const tally = { removed: 0 }
    processDirtyBatch(paths, undefined, () => { throw new Error('disk full') }, dir, undefined, undefined, undefined, undefined, tally)
    expect(tally.removed).toBe(0)
  })
})
