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
