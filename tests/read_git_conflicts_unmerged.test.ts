/** `conflicts` finds the files git itself reports as unmerged, not only the files the index walk would take. Fixture provenance: HAND-DERIVED. Each repository is made in a temp folder by real git commands (a branch edits the same line of each file as the base branch, one file is edited on one side and deleted on the other), so the conflicted set follows from git's own merge, not from the reader. */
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

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

/** A repository whose merge of `topic` into `main` stops with conflicts in the named files, and with `gone.txt` edited on one side and deleted on the other. */
function conflictedRepo(conflicted: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-unmerged-'))
  roots.push(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Scratch Tester')
  git(root, 'config', 'user.email', 'scratch@example.invalid')
  for (const f of conflicted) put(root, f, 'one\nshared\nthree\n')
  put(root, 'gone.txt', 'keep\nme\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  git(root, 'checkout', '-q', '-b', 'topic')
  for (const f of conflicted) put(root, f, 'one\ntopic side\nthree\n')
  put(root, 'gone.txt', 'keep\nedited on topic\n')
  git(root, 'commit', '-q', '-am', 'topic')
  git(root, 'checkout', '-q', 'main')
  for (const f of conflicted) put(root, f, 'one\nmain side\nthree\n')
  git(root, 'rm', '-q', 'gone.txt')
  git(root, 'commit', '-q', '-am', 'main')
  try {
    git(root, 'merge', 'topic')
  } catch {
    // A conflicting merge exits 1 and leaves the conflict in the tree, which is the state under test.
  }
  return root
}

function run(opts: Parameters<typeof runConflicts>[0]): { code: number; stdout: string } {
  let stdout = ''
  const orig = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  let code: number
  try {
    code = runConflicts(opts)
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = orig
  }
  return { code, stdout }
}

const slashed = (p: string): string => p.replaceAll('\\', '/')

describe('conflicts lists what git reports as unmerged', () => {
  it('reports a conflict in yarn.lock and one under .github/', () => {
    const root = conflictedRepo(['yarn.lock', '.github/ci.yml', 'plain.ts'])
    const { code, stdout } = run({ path: root, json: true })
    expect(code).toBe(0)
    const rows = (JSON.parse(stdout) as Array<{ filePath: string; regions: unknown[] }>).filter((r) => r.regions.length > 0)
    const names = rows.map((r) => slashed(r.filePath))
    expect(names.some((n) => n.endsWith('/yarn.lock'))).toBe(true)
    expect(names.some((n) => n.endsWith('/.github/ci.yml'))).toBe(true)
    expect(names.some((n) => n.endsWith('/plain.ts'))).toBe(true)
  })

  it('lists each file once, and names a file with no markers as unmerged', () => {
    const root = conflictedRepo(['plain.ts', 'notes.txt'])
    const { stdout } = run({ path: root, json: true })
    const rows = JSON.parse(stdout) as Array<{ filePath: string; warnings: Array<{ message: string }> }>
    const names = rows.map((r) => slashed(r.filePath))
    expect(new Set(names).size).toBe(names.length)
    const gone = rows.find((r) => slashed(r.filePath).endsWith('/gone.txt'))
    expect(gone?.warnings[0]?.message).toMatch(/unmerged/)
  })

  it('a path argument limits the git list too', () => {
    const root = conflictedRepo(['sub/a.ts', 'other/b.ts'])
    const { stdout } = run({ path: join(root, 'sub'), json: true })
    const names = (JSON.parse(stdout) as Array<{ filePath: string }>).map((r) => slashed(r.filePath))
    expect(names.some((n) => n.endsWith('/sub/a.ts'))).toBe(true)
    expect(names.some((n) => n.endsWith('/other/b.ts'))).toBe(false)
    expect(names.some((n) => n.endsWith('/gone.txt'))).toBe(false)
  })

  it('a clean repository still says there are none', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-unmerged-'))
    roots.push(root)
    git(root, 'init', '-q', '-b', 'main')
    git(root, 'config', 'user.name', 'Scratch Tester')
    git(root, 'config', 'user.email', 'scratch@example.invalid')
    put(root, 'a.ts', 'x\n')
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'one')
    const { stdout } = run({ path: root })
    expect(stdout).toContain('No conflicts found.')
  })

  it('a folder outside any repository is still scanned for markers', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-conflicts-unmerged-'))
    roots.push(root)
    put(root, 'marked.ts', '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')
    const { stdout } = run({ path: root, summary: true })
    expect(stdout).toContain('marked.ts -- 1 conflict')
  })
})
