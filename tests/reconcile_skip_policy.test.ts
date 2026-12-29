import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { dataDir, globalDbPath } from '../src/constants.js'
import { appendReconcileRequest } from '../src/dirty_queue.js'
import { recordIndexedRoot } from '../src/indexed_roots.js'
import { reconcileProjectWith } from '../src/reconcile.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'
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
    fs.writeFileSync(path.join(dir, 'big.bin.ts'), 'x'.repeat((LARGE_FILE_SKIP_KB + 1) * 1024))
    fs.writeFileSync(path.join(dir, 'small.ts'), 'export const small = 1\n')

    const dbPath = path.join(indexableDir(), 'global.db')
    const listing = {
      files: [resolveIndexPath('big.bin.ts', dir), resolveIndexPath('small.ts', dir)],
      timedOut: false,
    }
    const result = reconcileProjectWith({ cwd: dir, dbPath, dryRun: true }, listing)

    expect(result.added).toContain(resolveIndexPath('small.ts', dir))
    expect(result.added).not.toContain(resolveIndexPath('big.bin.ts', dir))
  })
})

// PROVENANCE: FORMAT-DERIVED. The sweep's outcome line is the one src/reconcile_requests.ts::logOutcome appends to worker-errors.log ("swept <root>: <n> scanned, <m> queued"); tests/worker_stop_reaps_held_git.test.ts reads the same line from a real daemon's log.
function sweepOutcome(dir: string): string | null {
  try {
    return /reconcile request for .*?: (swept .*)$/m.exec(fs.readFileSync(workerErrorLogPath(dir), 'utf8'))?.[1]?.trim() ?? null
  } catch {
    return null
  }
}

describe('worker idles out when a reconcile sweep finds only skip-eligible drift', () => {
  it('keeps the skip-eligible file out of the sweep queue and leaves by itself once the idle period passes', async () => {
    const dir = gitRepoWithCommit()
    trackBigFile(dir, 'big.bin.ts')
    recordIndexedRoot(dir, globalDbPath())
    appendReconcileRequest(dataDir(), dir)

    // The loop's own promise is the exit event: it settles only when the idle exit fires, and a daemon that never went idle would leave this await to the framework's per-test limit.
    await runWorkerLoop(dataDir(), 5, () => false, { pidFileGraceMs: DAY_MS, idleExitMs: 2_000 })

    const outcome = sweepOutcome(dataDir())
    expect(outcome, 'the daemon swept the requested project').not.toBeNull()
    const counts = /: (\d+) scanned, (\d+) queued/.exec(outcome ?? '')
    expect(counts, 'the outcome line carries the scanned and queued counts').not.toBeNull()
    // HAND-DERIVED: the repo's other tracked file is plain text, which `index` skips for want of a language, and the one source file is over large_file_skip_kb, so the sweep has nothing to queue.
    expect(Number(counts?.[1]), 'the sweep scanned the tracked files').toBeGreaterThan(1)
    expect(Number(counts?.[2]), 'the sweep queued nothing').toBe(0)
  })
})
