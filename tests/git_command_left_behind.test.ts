/** Files a git command leaves behind for the index: a conflicted merge whose HEAD did not move, a rename's old path, and `git merge-base`, which moves nothing. Rows run the post hook with a Claude Code payload (exit code in tool_response), a Copilot CLI payload and a Codex payload (neither sends an exit code), and a real scratch repository. */
// PROVENANCE: payload shapes are FORMAT-DERIVED from extractExitCode in src/hooks_bash_post.ts (exit_code in tool_response; Copilot CLI and Codex carry no code) and tests/hooks_bash.test.ts _tg_harness rows; repository states are HAND-DERIVED with real git, never mocked.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { join } from 'node:path'

import type * as GitAsyncModule from '../src/git_async.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDir } from '../src/constants.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { isHeadMovingGitCommand } from '../src/hooks_bash_commands.js'
import { clearDirtyQueue, getDirtyPaths } from '../src/hooks_index.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { makeHookEvent } from './helpers/hook-event.js'

const seam = vi.hoisted(() => ({ calls: [] as string[][] }))

vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = await importOriginal<typeof GitAsyncModule>()
  return {
    ...actual,
    runGitAsync: (args: string[], opts?: Parameters<typeof actual.runGitAsync>[1]) => {
      seam.calls.push(args)
      return actual.runGitAsync(args, opts?.timeoutMs === undefined ? opts : { ...opts, timeoutMs: 120_000 })
    },
  }
})

function git(cwd: string, ...args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8' })
  return { status: r.status, stdout: r.stdout.trim() }
}

function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args)
  expect(r.status, `git ${args.join(' ')}`).toBe(0)
  return r.stdout
}

function commitFile(dir: string, name: string, body: string): void {
  fs.writeFileSync(join(dir, name), body)
  gitOk(dir, 'add', name)
  gitOk(dir, 'commit', '-qm', `write ${name}`)
}

const HOSTS = ['claude_code', 'copilot_cli', 'codex'] as const
type Host = (typeof HOSTS)[number]

async function postBash(command: string, cwd: string, host: Host): Promise<void> {
  const raw: Record<string, unknown> = { tool_name: 'Bash', tool_input: { command }, tool_response: '', cwd }
  if (host === 'claude_code') raw['tool_response'] = { output: '', exit_code: 0 }
  else raw['_tg_harness'] = host
  await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: `left-behind-${host}`, raw }))
}

const dirty = (): string[] => getDirtyPaths().map(foldPath)
const folded = (rel: string, root: string): string => foldPath(resolveIndexPath(rel, root))
const reconcileRequests = (): unknown[] => {
  const file = reconcileRequestPathFor(dataDir())
  return parseReconcileRequests(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
}
const diffReads = (): string[][] => seam.calls.filter((c) => c[0] === 'diff')

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  seam.calls.length = 0
  fs.rmSync(reconcileRequestPathFor(dataDir()), { force: true })
})

/** A repository whose last move was an older commit touching old.txt, with a feature branch that conflicts with main on a.txt. */
function conflictingRepo(): string {
  const dir = gitRepoWithCommit()
  const main = gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  gitOk(dir, 'checkout', '-qb', 'feature')
  commitFile(dir, 'a.txt', 'feature\n')
  gitOk(dir, 'checkout', '-q', main)
  commitFile(dir, 'a.txt', 'main\n')
  commitFile(dir, 'old.txt', 'older move\n')
  return dir
}

describe('git merge-base is not a head-moving command', () => {
  it('names merge-base as moving nothing and keeps every moving form', () => {
    expect(isHeadMovingGitCommand('git merge-base main HEAD')).toBe(false)
    expect(isHeadMovingGitCommand('git merge main')).toBe(true)
    expect(isHeadMovingGitCommand('git checkout feature')).toBe(true)
    expect(isHeadMovingGitCommand('git switch -c x')).toBe(true)
    expect(isHeadMovingGitCommand('git rebase main')).toBe(true)
    expect(isHeadMovingGitCommand('git stash branch b')).toBe(true)
  })

  for (const host of HOSTS) {
    it(`runs no extra git read after it (${host})`, async () => {
      const dir = gitRepoWithCommit()
      await postBash('git merge-base main HEAD', dir, host)
      expect(diffReads()).toEqual([])
      expect(dirty()).toEqual([])
    })
  }
})

describe('a rename across a checkout', () => {
  for (const host of HOSTS) {
    it(`queues the old and the new name, as they are on disk (${host})`, async () => {
      const dir = gitRepoWithCommit()
      const original = gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
      gitOk(dir, 'checkout', '-qb', 'feature')
      gitOk(dir, 'mv', 'a.txt', '\u00e9 renamed.txt')
      gitOk(dir, 'commit', '-qm', 'rename')
      gitOk(dir, 'checkout', '-q', original)
      await postBash('git checkout feature', dir, host)
      expect(dirty().sort()).toEqual([folded('a.txt', dir), folded('\u00e9 renamed.txt', dir)].sort())
    })
  }
})

describe('a conflicted merge whose HEAD did not move', () => {
  const forms = ['git merge feature || git status', 'git merge feature | tail -3', 'git merge feature']
  for (const host of HOSTS) {
    for (const form of forms) {
      it(`requests a reconcile for "${form}" (${host})`, async () => {
        const dir = conflictingRepo()
        expect(git(dir, 'merge', 'feature').status).not.toBe(0)
        await postBash(form, dir, host)
        expect(reconcileRequests().length).toBeGreaterThanOrEqual(1)
      })
    }
  }

  it('finds the marker through the git folder of a linked worktree', async () => {
    const dir = conflictingRepo()
    const linked = join(dir, '..', `linked-${Date.now()}`)
    const main = gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
    gitOk(dir, 'checkout', '-q', '--detach')
    gitOk(dir, 'worktree', 'add', '-q', linked, main)
    expect(git(linked, 'merge', 'feature').status).not.toBe(0)
    await postBash('git merge feature || git status', linked, 'claude_code')
    expect(reconcileRequests().length).toBeGreaterThanOrEqual(1)
  })

  it('leaves a merge that went through as it was, with no reconcile', async () => {
    const dir = gitRepoWithCommit()
    const main = gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
    gitOk(dir, 'checkout', '-qb', 'feature')
    commitFile(dir, 'b.txt', 'b\n')
    gitOk(dir, 'checkout', '-q', main)
    gitOk(dir, 'merge', '-q', '--ff-only', 'feature')
    await postBash('git merge --ff-only feature', dir, 'claude_code')
    expect(dirty()).toEqual([folded('b.txt', dir)])
    expect(reconcileRequests()).toEqual([])
  })
})
