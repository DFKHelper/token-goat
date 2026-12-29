import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { dirtyQueueKey, dirtyQueuePathFor } from '../src/dirty_queue.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { reconcileProject } from '../src/reconcile.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'

// The sweep would otherwise start a real detached worker for the queue it appends to.
beforeEach(() => {
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '1')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/** Stages a one-line TypeScript file the sweep lists: the fixture's own `a.txt` has no language, which `index` skips, so the sweep leaves it out. */
function trackSource(dir: string, file: string): void {
  fs.writeFileSync(file, 'export const a = 1\n')
  execFileSync('git', ['add', path.basename(file)], { cwd: dir, stdio: 'ignore' })
}

/** Raw lines in the live queue that name `file`, counting duplicates. */
function liveQueueCount(file: string): number {
  const queue = dirtyQueuePathFor(dataDir())
  if (!fs.existsSync(queue)) return 0
  const lines = fs.readFileSync(queue, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '')
  return lines.filter((l) => dirtyQueueKey(l) === dirtyQueueKey(file)).length
}

describe('a repeated sweep does not append a path the queue already holds', () => {
  it('keeps the live queue at one line for the file across repeated sweeps', () => {
    const dir = gitRepoWithCommit()
    recordIndexedRoot(dir, globalDbPath())
    const file = path.join(dir, 'a.ts')
    trackSource(dir, file)

    const first = reconcileProject({ cwd: dir })
    expect(first.enqueued, 'the first sweep did not queue the untracked file').toBe(1)
    expect(liveQueueCount(file), 'the first sweep did not write one queue line').toBe(1)

    for (let sweep = 1; sweep <= 3; sweep++) {
      const again = reconcileProject({ cwd: dir })
      expect(again.enqueued, `sweep ${sweep + 1} appended a path the queue still holds`).toBe(0)
      expect(again.alreadyPending, `sweep ${sweep + 1} did not report the pending path as pending`).toBe(1)
      expect(liveQueueCount(file), `the live queue grew on sweep ${sweep + 1}`).toBe(1)
    }
  })

  it('does not append a path that a .draining file still holds', () => {
    const dir = gitRepoWithCommit()
    recordIndexedRoot(dir, globalDbPath())
    const file = path.join(dir, 'a.ts')
    trackSource(dir, file)
    // A claim whose .draining file could not be cleared: the path is in it, and the live queue has no copy.
    const queue = dirtyQueuePathFor(dataDir())
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    fs.writeFileSync(`${queue}.draining`, `${file}\n`)

    const swept = reconcileProject({ cwd: dir })

    expect(swept.enqueued, 'a sweep appended a path a .draining file still holds').toBe(0)
    expect(swept.alreadyPending, 'the path held by a .draining file was not reported as pending').toBe(1)
    expect(liveQueueCount(file), 'the sweep wrote the pending path into the live queue').toBe(0)
  })
})
