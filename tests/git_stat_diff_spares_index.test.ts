// Regression: a `git diff --stat` the resume packet and the compaction manifest run refreshed the index by default, which takes .git/index.lock and rewrites the index; it must leave the index alone, while the name and patch forms keep git's own behaviour.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { gitExecutable, gitInvocation, runGit } from '../src/util.js'

// Provenance: FORMAT-DERIVED git-diff(1) and git-config(1) `diff.autoRefreshIndex` (documented as the switch for the index refresh `git diff` otherwise performs; read from the installed git's own documentation).
let repo: string

function git(...args: string[]): void {
  execFileSync(gitExecutable(), ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], { cwd: repo, stdio: 'ignore' })
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'tg-stat-index-'))
  git('init', '-q')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  writeFileSync(join(repo, 'b.txt'), 'two\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  // Touched but unchanged: a newer mtime makes the stat data in the index stale while the content is identical.
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(repo, 'a.txt'), later, later)
  writeFileSync(join(repo, 'b.txt'), 'two changed\n')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('git diff --stat as the resume packet and manifest run it', () => {
  it('leaves the index bytes unchanged and lists only the file whose content changed', () => {
    const before = readFileSync(join(repo, '.git', 'index'))
    const result = runGit(['diff', '--no-color', '--stat', 'HEAD'], { cwd: repo })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('b.txt')
    expect(result.stdout).not.toContain('a.txt')
    expect(Buffer.compare(readFileSync(join(repo, '.git', 'index')), before)).toBe(0)
  })

  it('adds the no-refresh option to a --stat diff only', () => {
    expect(gitInvocation(['diff', '--stat'])).toContain('diff.autoRefreshIndex=false')
    expect(gitInvocation(['diff', '--no-color', '--stat', 'HEAD'])).toContain('diff.autoRefreshIndex=false')
    expect(gitInvocation(['diff', '--name-only'])).not.toContain('diff.autoRefreshIndex=false')
    expect(gitInvocation(['diff', '-U3', 'HEAD'])).not.toContain('diff.autoRefreshIndex=false')
    expect(gitInvocation(['status', '--porcelain'])).not.toContain('diff.autoRefreshIndex=false')
  })
})
