/** The resume packet lists staged changes, not only unstaged ones: `git diff --stat` alone compares the work tree with the index, so a file added to the index and left there was named by status and then missing from the diffstat. The packet now compares with HEAD, as the manifest does, and with the index before the first commit; a git that fails reads as unknown, never as a clean tree. Real repositories in temp folders; the git calls pass through a wrapper that only records them and, for the failure rows, answers one command. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as util from '../src/util.js'

// The product gives git 5 s; these rows are about what git answered, so its answer is always waited for.
const GIT_ROOM_MS = vi.hoisted(() => 60_000)
const seen = vi.hoisted(() => ({ failing: null as string | null }))
vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof util>()
  return {
    ...actual,
    runGitAsyncLazy: async (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      if (seen.failing !== null && args[0] === seen.failing) return { stdout: '', stderr: 'killed', exitCode: -1, unfinished: true, timedOut: true }
      return actual.runGit(args, { ...opts, timeoutMs: GIT_ROOM_MS })
    },
  }
})

import { saveSessionState } from '../src/session_store.js'
import { importSessionState, recordFileEdit } from '../src/session.js'
import { clearModuleCaches } from '../src/reset.js'

const { buildResumePacket } = await import('../src/resume.js')

// Provenance: FORMAT-DERIVED git-diff(1) ("git diff [--options] <commit>" compares the work tree with a commit; "--cached" compares the index with a commit or, with none, HEAD) and git-status(1) `--porcelain` XY codes (`A ` staged add, ` M` unstaged change, `AM` both). The repositories are made with the git binary itself.
let repo: string
let seq = 0

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: repo, stdio: 'ignore' })
}

function session(): string {
  seq += 1
  const sid = `staged-changes-${seq}`
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  recordFileEdit(join(repo, 'one.txt'))
  saveSessionState(sid)
  return sid
}

async function packet(): Promise<string> {
  return (await buildResumePacket(session())) ?? ''
}

beforeEach(() => {
  clearModuleCaches()
  seen.failing = null
  repo = mkdtempSync(join(tmpdir(), 'tg-resume-staged-'))
  git('init', '-q')
  vi.spyOn(process, 'cwd').mockReturnValue(repo)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function committedPair(): void {
  writeFileSync(join(repo, 'one.txt'), 'one\n')
  writeFileSync(join(repo, 'two.txt'), 'two\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
}

describe('the resume packet and staged changes', () => {
  it('lists a file that is only staged', async () => {
    committedPair()
    writeFileSync(join(repo, 'one.txt'), 'one staged\n')
    git('add', 'one.txt')

    const text = await packet()

    expect(text).toContain('## Uncommitted changes')
    expect(text).toContain('one.txt')
  })

  it('lists a file that is only unstaged', async () => {
    committedPair()
    writeFileSync(join(repo, 'two.txt'), 'two unstaged\n')

    const text = await packet()

    expect(text).toContain('## Uncommitted changes')
    expect(text).toContain('two.txt')
  })

  it('lists a staged file and an unstaged one together, and a file changed both ways once', async () => {
    committedPair()
    writeFileSync(join(repo, 'one.txt'), 'one staged\n')
    git('add', 'one.txt')
    writeFileSync(join(repo, 'two.txt'), 'two unstaged\n')

    const both = await packet()
    expect(both).toContain('one.txt')
    expect(both).toContain('two.txt')

    writeFileSync(join(repo, 'one.txt'), 'one staged and then changed again\n')
    const twice = await packet()
    expect(twice.split('\n').filter((line) => line.includes('one.txt') && line.includes('|'))).toHaveLength(1)
  })

  it('lists a staged file before the first commit, where HEAD does not exist', async () => {
    writeFileSync(join(repo, 'one.txt'), 'one\n')
    git('add', 'one.txt')

    const text = await packet()

    expect(text).toContain('## Uncommitted changes')
    expect(text).toContain('one.txt')
    expect(text).not.toContain('unknown')
  })

  it('prints no section for a clean tree', async () => {
    committedPair()

    expect(await packet()).not.toContain('Uncommitted changes')
  })

  it('says unknown, and not clean, when the diff git runs does not finish', async () => {
    committedPair()
    writeFileSync(join(repo, 'one.txt'), 'one staged\n')
    git('add', 'one.txt')
    seen.failing = 'diff'

    const text = await packet()

    expect(text).toContain('whether the tree has uncommitted changes is unknown')
  })

  it('says unknown, and not clean, when git cannot say whether HEAD exists', async () => {
    committedPair()
    writeFileSync(join(repo, 'one.txt'), 'one staged\n')
    git('add', 'one.txt')
    seen.failing = 'rev-parse'

    const text = await packet()

    expect(text).toContain('whether the tree has uncommitted changes is unknown')
  })
})
