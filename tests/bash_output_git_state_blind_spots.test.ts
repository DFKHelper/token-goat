/** What the recall hint's git fingerprint (HEAD sha, status listing, stat of listed paths) cannot see: the index content, a ref other than HEAD, and the branch name. A result stored for such a command must read as changed, and a plain repeated `git diff` must still read as unchanged. The fingerprint is host-independent: Claude Code, Copilot CLI and Codex payloads all reach it through the same storeBashOutputSync call, so one set of rows covers the three. */
// PROVENANCE: HAND-DERIVED. Repository states are built with real git in a scratch repo (tests/helpers/git-repo.ts); the index is moved with `git update-index --cacheinfo` so the status listing and the working file's stat stay exactly as they were.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { getBashOutput, isBashEntryStale } from '../src/bash_output_cache.js'
import { clearModuleCaches } from '../src/reset.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { storedBashOutputSync } from './helpers/canned_git.js'

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8' })
  expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0)
  return r.stdout.trim()
}

const lines = (changed: number[]): string => Array.from({ length: 20 }, (_, i) => (changed.includes(i) ? `changed ${i}` : `line ${i}`)).join('\n') + '\n'

/** Puts `content` in the index for a.txt without touching the working file. */
function stageContent(dir: string, content: string): void {
  const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: content, encoding: 'utf8' }).stdout.trim()
  git(dir, 'update-index', '--cacheinfo', `100644,${blob},a.txt`)
}

async function stale(cmd: string, dir: string, change: () => void): Promise<boolean> {
  const id = storedBashOutputSync(cmd, 'x\n'.repeat(40), 0, dir)
  const entry = await getBashOutput(id)
  if (entry === null) throw new Error('the entry just stored did not come back')
  change()
  clearModuleCaches()
  return isBashEntryStale(entry, cmd, dir)
}

beforeEach(() => clearModuleCaches())

/** a.txt modified in the working tree (all of lines 0, 10, 19) and partly staged, so status lists it as `MM`. */
function partlyStagedRepo(): string {
  const dir = gitRepoWithCommit()
  fs.writeFileSync(join(dir, 'a.txt'), lines([]))
  git(dir, 'add', 'a.txt')
  git(dir, 'commit', '-qm', 'twenty lines')
  fs.writeFileSync(join(dir, 'a.txt'), lines([0, 10, 19]))
  stageContent(dir, lines([0]))
  expect(git(dir, 'status', '--porcelain')).toMatch(/^MM a\.txt/)
  return dir
}

describe('a git command the fingerprint is blind to', () => {
  for (const flag of ['--cached', '--staged']) {
    it(`reads git diff ${flag} as changed after one more staged hunk of a file in both states`, async () => {
      const dir = partlyStagedRepo()
      expect(await stale(`git diff ${flag}`, dir, () => stageContent(dir, lines([0, 19])))).toBe(true)
      expect(git(dir, 'status', '--porcelain')).toMatch(/^MM a\.txt/)
    })
  }

  it('reads git diff --cached behind a cd, and after git -C, as changed after one more staged hunk', async () => {
    const dir = partlyStagedRepo()
    fs.mkdirSync(join(dir, 'sub'))
    expect(await stale('cd sub && git diff --cached', dir, () => stageContent(dir, lines([0, 19])))).toBe(true)
    expect(await stale('git -C sub diff --cached', dir, () => stageContent(dir, lines([0, 10])))).toBe(true)
    expect(await stale('cd sub; git diff main~0', dir, () => undefined)).toBe(true)
  })

  it('reads a diff against a ref, a range and the index as unknown, even with a path on the line', async () => {
    const dir = partlyStagedRepo()
    for (const cmd of ['git diff main~0', 'git diff HEAD~0..HEAD', 'git diff --cached', 'git diff --cached a.txt', 'git diff HEAD~0 a.txt', 'git diff a.txt ghost.txt']) {
      expect(await stale(cmd, dir, () => undefined), cmd).toBe(true)
    }
  })

  it('reads a repeated diff of a file that is on disk and names no branch or tag as unchanged', async () => {
    const dir = partlyStagedRepo()
    fs.mkdirSync(join(dir, 'sub'))
    fs.writeFileSync(join(dir, 'sub', 'b.txt'), 'b\n')
    for (const cmd of ['git diff a.txt', 'git diff a.txt sub/b.txt', 'git diff sub', 'cd sub && git diff b.txt', 'git -C sub diff b.txt']) {
      expect(await stale(cmd, dir, () => undefined), cmd).toBe(false)
    }
  })

  it('keeps a diff of a name that is a branch or a tag as unknown, and a file that has changed as changed', async () => {
    const dir = partlyStagedRepo()
    fs.writeFileSync(join(dir, 'tagged'), 'x\n')
    fs.writeFileSync(join(dir, 'brn'), 'x\n')
    git(dir, 'tag', 'tagged')
    git(dir, 'branch', 'brn')
    expect(await stale('git diff tagged', dir, () => undefined)).toBe(true)
    expect(await stale('git diff brn', dir, () => undefined)).toBe(true)
    expect(await stale('git diff a.txt', dir, () => fs.writeFileSync(join(dir, 'a.txt'), lines([3])))).toBe(true)
  })

  it('reads a diff against a named ref as unknown', async () => {
    const dir = partlyStagedRepo()
    expect(await stale('git diff main~0', dir, () => undefined)).toBe(true)
  })

  it('reads git status as changed when a new branch names the same commit', async () => {
    const dir = gitRepoWithCommit()
    expect(await stale('git status -- a.txt', dir, () => {
      git(dir, 'branch', 'other')
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/other')
    })).toBe(true)
  })

  it('still reads a plain repeated git diff, git diff HEAD and scoped status with nothing changed as unchanged', async () => {
    const dir = partlyStagedRepo()
    expect(await stale('git diff', dir, () => undefined)).toBe(false)
    expect(await stale('git diff HEAD', dir, () => undefined)).toBe(false)
    expect(await stale('git diff -- a.txt', dir, () => undefined)).toBe(false)
    expect(await stale('git status -- a.txt', dir, () => undefined)).toBe(false)
  })
})
