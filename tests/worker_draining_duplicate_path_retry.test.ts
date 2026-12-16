/** A path named by two recovered `.draining` files is charged one transient retry per cycle, not one per file: stage (a) reprocesses each recovered file's batch on its own, so a path both files list is bumped twice. Pinned through drainOnce with a remover that refuses the path, so pruneDirtyPath requeues it through bumpAndCheckRetry. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb, getDb } from '../src/db.js'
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

describe('a path named by two recovered draining files is charged one retry per cycle', () => {
  it('bumps its retry count once when both recovered files name it', () => {
    const dir = scratch('tg-draining-dup-')
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    // Never created on disk, so the drain treats it as a deletion and prunes it, and the refused remove below sends it to a retry.
    const gone = path.join(dir, 'gone_dup.ts')
    const draining = `${queuePath}.draining`
    fs.writeFileSync(draining, `${gone}\n`)
    fs.writeFileSync(`${draining}.alt-requeue-1-1`, `${gone}\n`)

    drainOnce(dir, undefined, (absPath: string): void => {
      if (absPath === gone) throw new Error('remove refused for test')
    })

    const rows = getDb(path.join(dir, 'global.db')).prepare('SELECT retry_count FROM index_retries').all() as { retry_count: number }[]
    expect(rows.map((r) => r.retry_count), 'the path both draining files named was charged more than one retry in one cycle').toEqual([1])
  })
})
