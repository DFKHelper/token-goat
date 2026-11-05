import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { appendReconcileRequest } from '../src/dirty_queue.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { reconcileProjectWith } from '../src/reconcile.js'
import { resolveIndexPath } from '../src/paths.js'
import { runWorkerLoop } from '../src/worker.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { indexableDir } from './helpers/temp-config.js'

const LARGE_FILE_SKIP_KB = 2048
const DAY_MS = 24 * 60 * 60 * 1000

function trackBigFile(dir: string, name: string): void {
  fs.writeFileSync(path.join(dir, name), 'x'.repeat((LARGE_FILE_SKIP_KB + 1) * 1024))
  const env = { ...process.env, GIT_AUTHOR_DATE: '2020-01-02T03:04:05+00:00', GIT_COMMITTER_DATE: '2020-01-02T03:04:05+00:00' }
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', 'add', name], { cwd: dir, stdio: 'ignore', env })
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-m', `track ${name}`], { cwd: dir, stdio: 'ignore', env })
}

describe('reconcile sweep applies the parse skip policy to unindexed files', () => {
  it('does not queue a tracked file over large_file_skip_kb as added on every sweep', () => {
    const dir = gitRepoWithCommit()
    fs.writeFileSync(path.join(dir, 'big.bin.txt'), 'x'.repeat((LARGE_FILE_SKIP_KB + 1) * 1024))
    fs.writeFileSync(path.join(dir, 'small.txt'), 'small\n')

    const dbPath = path.join(indexableDir(), 'global.db')
    const listing = {
      files: [resolveIndexPath('big.bin.txt', dir), resolveIndexPath('small.txt', dir)],
      timedOut: false,
    }
    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, listing)

    expect(result.added).toContain(resolveIndexPath('small.txt', dir))
    expect(result.added).not.toContain(resolveIndexPath('big.bin.txt', dir))
  })
})

describe('worker idles out when a reconcile sweep finds only skip-eligible drift', () => {
  it('exits by itself after idleExitMs instead of spinning until the stop request', async () => {
    const dir = gitRepoWithCommit()
    trackBigFile(dir, 'big.bin.txt')
    recordIndexedRoot(dir, globalDbPath())
    appendReconcileRequest(dataDir(), dir)

    const started = Date.now()
    let stopRequested = false
    await runWorkerLoop(dataDir(), 5, () => {
      if (Date.now() - started > 20_000) stopRequested = true
      return stopRequested
    }, { pidFileGraceMs: DAY_MS, idleExitMs: 2_000 })

    expect(stopRequested).toBe(false)
  }, 60_000)
})
