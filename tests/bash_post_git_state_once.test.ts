// Provenance: HAND-DERIVED. The expected read counts come from the rule the commit 1451f0c61 states (one git-state read per Bash post request, memoised per directory, and no memo outliving its request) and from the fingerprint rule documented on computeBashFingerprints in src/bash_output_cache.ts (git-mutable commands and test runners fingerprint the git state). The lowest git transport, util.js runGit, is spied on and answers the two fingerprint calls from canned state; the handler, the output cache and the repository wrapper are real.
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { gitRepoWithCommit } from './helpers/git-repo.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { cannedFingerprintAnswer, cannedGit, type CannedGit } from './helpers/canned_git.js'
import { clearDirtyQueue } from '../src/hooks_index.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import type * as UtilTypes from '../src/util.js'

// The two git-state reads the fingerprint makes: `rev-parse --show-toplevel HEAD` and the porcelain status. Each is counted, then answered from the canned state.
const seam = vi.hoisted(() => ({ canned: null as CannedGit | null, revParse: 0, status: 0, asyncReads: [] as string[] }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilTypes>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      if (seam.canned === null) return actual.runGit(args, opts)
      const argv = args.join(' ')
      if (argv === 'rev-parse --show-toplevel HEAD') seam.revParse += 1
      if (argv === 'status --porcelain -z --untracked-files=all') seam.status += 1
      return cannedFingerprintAnswer(seam.canned, opts?.cwd, args) ?? actual.runGit(args, opts)
    },
    // The async git reads (hookGitRead) are recorded, then answered by the real repository.
    runGitAsyncLazy: (args: string[], opts?: Parameters<typeof actual.runGitAsyncLazy>[1]) => {
      if (seam.canned !== null) seam.asyncReads.push(args.join(' '))
      return actual.runGitAsyncLazy(args, opts)
    },
  }
})

function gitIn(dir: string, args: string[]): void {
  const res = spawnSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
}

function postBashEvent(command: string, cwd: string, output: string) {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: 'test-session',
    agentId: undefined,
    raw: { tool_name: 'Bash', tool_input: { command }, tool_response: output, cwd },
  })
}

// `mustRead` rows are commands whose stored entry carries a git fingerprint, so one request reads the state exactly once. The control row has no git fingerprint, so it may read at most once.
const REQUESTS = [
  { command: 'git diff --stat -- a.txt', output: ' a.txt | 2 +-\n'.repeat(300), mustRead: true },
  { command: 'git status -- a.txt', output: ' M a.txt\n'.repeat(300), mustRead: true },
  { command: 'npm test', output: 'PASS a.test.ts\n'.repeat(300), mustRead: true },
  { command: 'echo hello', output: 'hello\n', mustRead: false },
] as const

describe('the git state a Bash post request reads', () => {
  beforeEach(() => {
    clearModuleCaches()
    clearDirtyQueue()
    seam.canned = cannedGit()
    seam.revParse = 0
    seam.status = 0
    seam.asyncReads = []
  })

  afterEach(() => {
    seam.canned = null
  })

  it.each(REQUESTS)('reads each git-state call once per request: $command', async ({ command, output, mustRead }) => {
    const dir = gitRepoWithCommit()
    await postBashHandler(postBashEvent(command, dir, output))
    if (mustRead) {
      expect(seam.revParse, `HEAD reads for one request of ${command}`).toBe(1)
      expect(seam.status, `status reads for one request of ${command}`).toBe(1)
    } else {
      expect(seam.revParse, `HEAD reads for one request of ${command}, at most one`).toBeLessThanOrEqual(1)
      expect(seam.status, `status reads for one request of ${command}, at most one`).toBeLessThanOrEqual(1)
    }
  })

  it('starts a fresh git-state read for each request, so a memo never answers the next request', async () => {
    const dir = gitRepoWithCommit()
    const command = 'git diff --stat -- a.txt'
    const output = ' a.txt | 2 +-\n'.repeat(300)
    await postBashHandler(postBashEvent(command, dir, output))
    expect(seam.revParse, 'HEAD reads after request 1').toBe(1)
    await postBashHandler(postBashEvent(command, dir, output))
    expect(seam.revParse, 'HEAD reads after request 2: a memo that outlived request 1 would answer it without a read').toBe(2)
    expect(seam.status, 'status reads after request 2: the same memo would also skip this read').toBe(2)
  })

  it('reads each async git-state call once for a head-moving request, answered by the real repository', async () => {
    const dir = gitRepoWithCommit()
    gitIn(dir, ['commit', '--allow-empty', '-m', 'second'])
    gitIn(dir, ['reset', '--hard', 'HEAD~1'])
    seam.asyncReads = []
    await postBashHandler(postBashEvent('git reset --hard HEAD~1', dir, 'HEAD is now at 0000000 first\n'))
    expect(seam.asyncReads, 'the diff base read of a head-moving request').toContain('diff --name-only --no-renames -z HEAD@{1} HEAD')
    for (const read of new Set(seam.asyncReads)) {
      expect(seam.asyncReads.filter((r) => r === read), `reads of "${read}" for one request`).toHaveLength(1)
    }
  })
})
