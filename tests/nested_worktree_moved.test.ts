/** Regression: `git worktree move` rewrites only the `gitdir` file inside one `.git/worktrees/<name>` entry, so the `worktrees` folder's own mtime does not change and a long-lived process kept answering with the old folder. Provenance: the worktree is made and moved by the real git CLI (CAPTURE of git's own behaviour); the expected folders are HAND-DERIVED from the paths the test chose. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { nestedWorktreeRoots } from '../src/nested_worktrees.js'
import { normalizePath } from '../src/paths.js'

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' })
}

let base: string
let root: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-moved-wt-'))
  root = normalizePath(path.join(base, 'proj'))
  fs.mkdirSync(root)
  git(root, 'init', '-q')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'x')
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('nestedWorktreeRoots after git worktree move', () => {
  it('answers with the new folder and not the old one', () => {
    const before = `${root}/.claude/worktrees/a`
    const after = `${root}/.claude/worktrees/b`
    git(root, 'worktree', 'add', '-q', before)
    expect(nestedWorktreeRoots(root).map((r) => r.toLowerCase())).toEqual([before.toLowerCase()])
    git(root, 'worktree', 'move', before, after)
    expect(nestedWorktreeRoots(root).map((r) => r.toLowerCase())).toEqual([after.toLowerCase()])
  })

  it('answers with no root once the worktree moved outside the project', () => {
    const before = `${root}/.claude/worktrees/a`
    git(root, 'worktree', 'add', '-q', before)
    expect(nestedWorktreeRoots(root)).toHaveLength(1)
    git(root, 'worktree', 'move', before, `${root}-out`)
    expect(nestedWorktreeRoots(root)).toEqual([])
  })

  it('keeps the answer while nothing changed', () => {
    git(root, 'worktree', 'add', '-q', `${root}/.claude/worktrees/a`)
    const first = nestedWorktreeRoots(root)
    expect(nestedWorktreeRoots(root)).toBe(first)
  })
})
