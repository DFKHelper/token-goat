/** `diff "file::symbol"` on a file git has unmerged compares it with HEAD and says so, where git's own combined diff (`diff --cc`, `@@@` headers) read as "no changes". Fixture provenance: HAND-DERIVED. A real temporary repository is merged by real git commands so that both branches edit the same line of `foo`; the output shape of the combined diff is git's own (git-scm.com/docs/git-diff, "combined diff format"). */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff } from '../src/read_git.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

const git = (args: string[]): void => {
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore', timeout: 30000 })
}
const fn = (name: string, value: string): string => `export function ${name}(): string {\n  const v = '${value}'\n  return v\n}\n`

function capture(fn2: () => number): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  const o = process.stdout.write.bind(process.stdout)
  const e = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: unknown) => { out += String(c); return true }) as typeof process.stdout.write
  process.stderr.write = ((c: unknown) => { err += String(c); return true }) as typeof process.stderr.write
  try {
    return { code: fn2(), out, err }
  } finally {
    process.stdout.write = o
    process.stderr.write = e
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-diff-unmerged-')))
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'scratch@example.invalid'])
  git(['config', 'user.name', 'Scratch Tester'])
  fs.writeFileSync(path.join(root, 'f.ts'), fn('foo', 'base'))
  fs.writeFileSync(path.join(root, 'clean.ts'), fn('bar', 'base'))
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'base'])
  git(['checkout', '-q', '-b', 'topic'])
  fs.writeFileSync(path.join(root, 'f.ts'), fn('foo', 'topic'))
  git(['commit', '-q', '-am', 'topic'])
  git(['checkout', '-q', 'main'])
  fs.writeFileSync(path.join(root, 'f.ts'), fn('foo', 'main'))
  git(['commit', '-q', '-am', 'main'])
  try {
    git(['merge', 'topic'])
  } catch {
    // A conflicting merge exits 1 and leaves the conflict in the tree, which is the state under test.
  }
  fs.writeFileSync(path.join(root, 'clean.ts'), fn('bar', 'edited'))
  indexFileSync(normalizePath(path.join(root, 'f.ts')))
  indexFileSync(normalizePath(path.join(root, 'clean.ts')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('symbol diff of an unmerged file', () => {
  it('shows hunks, not "No changes", and names token-goat conflicts', () => {
    const r = capture(() => runDiff({ spec: `${path.join(root, 'f.ts')}::foo`, projectRoot: root }))
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('No changes')
    expect(r.out).toMatch(/@@ -/)
    expect(r.out).toContain('unmerged')
    expect(r.out).toContain('token-goat conflicts')
  })

  it('says so in JSON by an unmerged key, with the hunks', () => {
    const r = capture(() => runDiff({ spec: `${path.join(root, 'f.ts')}::foo`, projectRoot: root, json: true }))
    const parsed = JSON.parse(r.out) as { unmerged?: boolean; hunks: unknown[] }
    expect(parsed.unmerged).toBe(true)
    expect(parsed.hunks.length).toBeGreaterThan(0)
  })

  it('a file with no conflict answers as before: no note, no key', () => {
    const text = capture(() => runDiff({ spec: `${path.join(root, 'clean.ts')}::bar`, projectRoot: root }))
    expect(text.out).toContain('edited')
    expect(text.out).not.toContain('unmerged')
    const json = capture(() => runDiff({ spec: `${path.join(root, 'clean.ts')}::bar`, projectRoot: root, json: true }))
    expect(Object.keys(JSON.parse(json.out) as object)).not.toContain('unmerged')
  })
})
