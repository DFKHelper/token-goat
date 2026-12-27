// One path whose prune fails and whose retry count cannot be written must not stop the paths after it, and its retries stop. Before the fix, pruneDirtyPath requeued from its catch with no guard, bumpRetryCount threw on the lasting write failure, the throw left the claimed file in place, and the same batch repeated every cycle without ever reaching the paths behind it. Provenance: HAND-DERIVED. The lasting write failure is a SQLite trigger on index_retries that aborts the insert for one path, the failure mode a locked or full database gives; the three-path batch order is the claimed file's line order.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb, getDb, MAX_TRANSIENT_RETRIES } from '../src/db.js'
import { dirtyQueuePathFor, getDirtyPathsFor } from '../src/dirty_queue.js'
import { drainOnce } from '../src/worker.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function setup(): { dir: string; paths: [string, string, string]; removed: string[]; remove: (p: string) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failing-path-'))
  dirs.push(dir)
  const queuePath = dirtyQueuePathFor(dir)
  fs.mkdirSync(path.dirname(queuePath), { recursive: true })
  // Never created on disk, so the drain treats each as a deletion to prune.
  const paths: [string, string, string] = [path.join(dir, 'gone_a.ts'), path.join(dir, 'gone_b.ts'), path.join(dir, 'gone_c.ts')]
  fs.writeFileSync(queuePath, `${paths.join('\n')}\n`)
  getDb(path.join(dir, 'global.db')).exec(
    `CREATE TRIGGER fail_one_path BEFORE INSERT ON index_retries WHEN NEW.path LIKE '%gone_b%' BEGIN SELECT RAISE(ABORT, 'disk I/O error (injected)'); END`,
  )
  const removed: string[] = []
  const remove = (p: string): void => {
    removed.push(p)
    if (p.includes('gone_b')) throw new Error('remove refused for test')
  }
  return { dir, paths, removed, remove }
}

describe('a path that fails to prune and cannot be charged a retry', () => {
  it('does not stop the paths behind it in the batch', () => {
    const { dir, paths, removed, remove } = setup()

    expect(() => drainOnce(dir, undefined, remove)).not.toThrow()

    expect(removed).toEqual(paths)
  })

  it('is retried a bounded number of times and then dropped', () => {
    const { dir, paths, remove } = setup()

    for (let cycle = 0; cycle < MAX_TRANSIENT_RETRIES + 4; cycle++) drainOnce(dir, undefined, remove)

    expect(getDirtyPathsFor(dir), 'the failing path is still queued after every retry was spent').toEqual([])
    expect(fs.existsSync(`${dirtyQueuePathFor(dir)}.draining`), 'a claimed file is left behind').toBe(false)
    expect(paths.length).toBe(3)
  })
})
