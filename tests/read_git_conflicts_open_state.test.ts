/** `conflicts` says why a file git still holds as unmerged has no markers: never "no conflicts", never line 0. Fixture provenance: HAND-DERIVED. Each repository is made in a temp folder by real git commands (a branch edits the same line as the base branch; one file is edited on one side and deleted on the other), then the working file is edited the way a user would, so the open state is git's own. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runConflicts } from '../src/read_git.js'

const roots: string[] = []

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' })
}

function put(root: string, rel: string, text: string | Buffer): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

/** A repository whose merge of `topic` into `main` stops with a conflict in `plain.ts` and a modify/delete conflict in `gone.txt`. */
function conflictedRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-open-'))
  roots.push(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Scratch Tester')
  git(root, 'config', 'user.email', 'scratch@example.invalid')
  put(root, 'plain.ts', 'one\nshared\nthree\n')
  put(root, 'gone.txt', 'keep\nme\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  git(root, 'checkout', '-q', '-b', 'topic')
  put(root, 'plain.ts', 'one\ntopic side\nthree\n')
  put(root, 'gone.txt', 'keep\nedited on topic\n')
  git(root, 'commit', '-q', '-am', 'topic')
  git(root, 'checkout', '-q', 'main')
  put(root, 'plain.ts', 'one\nmain side\nthree\n')
  git(root, 'rm', '-q', 'gone.txt')
  git(root, 'commit', '-q', '-am', 'main')
  try {
    git(root, 'merge', 'topic')
  } catch {
    // A conflicting merge exits 1 and leaves the conflict in the tree, which is the state under test.
  }
  return root
}

function run(opts: Parameters<typeof runConflicts>[0]): string {
  let stdout = ''
  const orig = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  try {
    runConflicts(opts)
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = orig
  }
  return stdout
}

const slashed = (p: string): string => p.replaceAll('\\', '/')
const row = (rows: Array<{ filePath: string; warnings: Array<{ message: string }> }>, name: string) => rows.find((r) => slashed(r.filePath).endsWith(`/${name}`))

describe('conflicts says why an open conflict has no markers', () => {
  it('markers edited out and not added: says the file still needs git add, in text, summary and JSON', () => {
    const root = conflictedRepo()
    put(root, 'plain.ts', 'one\nresolved\nthree\n')
    for (const opts of [{ path: root }, { path: root, summary: true }]) {
      const text = run(opts)
      expect(text).toMatch(/plain\.ts -- unmerged/)
      expect(text).toContain('git add')
      expect(text).not.toMatch(/plain\.ts -- no conflicts/)
      expect(text).not.toMatch(/line 0/)
    }
    const rows = JSON.parse(run({ path: root, json: true })) as Array<{ filePath: string; warnings: Array<{ message: string }> }>
    expect(row(rows, 'plain.ts')?.warnings[0]?.message).toContain('git add')
  })

  it('a modify/delete conflict is never called "no conflicts" and names no line 0', () => {
    const root = conflictedRepo()
    put(root, 'plain.ts', 'one\nresolved\nthree\n')
    for (const opts of [{ path: root }, { path: root, summary: true }]) {
      const text = run(opts)
      expect(text).toMatch(/gone\.txt -- unmerged/)
      expect(text).not.toMatch(/gone\.txt -- no conflicts/)
      expect(text).not.toMatch(/line 0/)
    }
  })

  it('a file missing from disk says so, and a file with a NUL byte says it is binary', () => {
    const root = conflictedRepo()
    rmSync(join(root, 'gone.txt'))
    put(root, 'plain.ts', Buffer.from([0x61, 0x00, 0x62, 0x0a]))
    const rows = JSON.parse(run({ path: root, json: true })) as Array<{ filePath: string; warnings: Array<{ message: string }> }>
    expect(row(rows, 'gone.txt')?.warnings[0]?.message).toContain('missing from disk')
    expect(row(rows, 'plain.ts')?.warnings[0]?.message).toContain('binary')
  })

  it('a file with markers still prints its conflicts, and a clean named file still says none', () => {
    const root = conflictedRepo()
    const text = run({ path: root, summary: true })
    expect(text).toMatch(/plain\.ts -- 1 conflict\n {2}lines /)
    put(root, 'clean.ts', 'x\n')
    expect(run({ path: join(root, 'clean.ts') })).toBe('No conflicts found.\n')
  })
})
