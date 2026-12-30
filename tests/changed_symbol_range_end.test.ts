/** Regression: `changed --symbol A..B` matched the hunks' line numbers (B's lines) against the symbols' working-tree lines, so a later save that moved lines changed the answer for an older range; and the plain file list printed a name unescaped. Provenance: HAND-DERIVED. Each test writes the source it diffs and the expected symbol names and lines follow from that text; the range semantics (`A..B` diffs B's tree, not the working tree) are git-diff(1), and the git runs here are real temp repositories. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runChanged } from '../src/read_git.js'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeRepo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-changed-range-')))
  roots.push(root)
  git(root, 'init')
  git(root, 'config', 'user.email', 'test@test.com')
  git(root, 'config', 'user.name', 'Test')
  return root
}

function changedOutput(opts: Parameters<typeof runChanged>[0]): string {
  const chunks: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
    chunks.push(String(c))
    return true
  })
  runChanged(opts)
  vi.restoreAllMocks()
  return chunks.join('')
}

const BASE = ['export function alpha() {', '  return 1', '}', '', 'export function beta() {', '  return 2', '}', ''].join('\n')
const PAD = Array.from({ length: 10 }, (_, i) => `// pad ${i}`).join('\n') + '\n'

function history(root: string): { file: string; first: string; second: string } {
  const file = join(root, 'mod.ts')
  writeFileSync(file, BASE)
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'one')
  const first = git(root, 'rev-parse', 'HEAD')
  writeFileSync(file, BASE.replace('return 2', 'return 22'))
  git(root, 'commit', '-am', 'two')
  const second = git(root, 'rev-parse', 'HEAD')
  return { file, first, second }
}

describe('changed --symbol matches lines at the end of the range', () => {
  it('names the symbol an older range changed after a later save moved every line', () => {
    const root = makeRepo()
    const { file, first, second } = history(root)
    writeFileSync(file, PAD + BASE.replace('return 2', 'return 22'))
    indexFileSync(normalizePath(file))
    const out = changedOutput({ ref: `${first}..${second}`, projectRoot: root, symbolMode: true })
    expect(out).toContain('beta')
    expect(out).not.toContain('alpha')
    expect(out).not.toContain('No symbols changed')
  })

  it('still answers from the working tree when the range has no end', () => {
    const root = makeRepo()
    const { file, first } = history(root)
    writeFileSync(file, PAD + BASE.replace('return 2', 'return 22'))
    indexFileSync(normalizePath(file))
    const out = changedOutput({ ref: first, projectRoot: root, symbolMode: true })
    expect(out).toContain('beta')
    expect(out).not.toContain('alpha')
  })

  it('still answers as before for a range ending at HEAD with nothing changed since', () => {
    const root = makeRepo()
    const { file, first } = history(root)
    indexFileSync(normalizePath(file))
    const out = changedOutput({ ref: `${first}..HEAD`, projectRoot: root, symbolMode: true })
    expect(out).toContain('beta')
    expect(out).not.toContain('alpha')
  })
})

describe('changed prints a file name display-safe', () => {
  it('escapes a format character in a listed name', () => {
    const root = makeRepo()
    const name = 'a\u202eb.ts'
    writeFileSync(join(root, name), 'export const x = 1\n')
    git(root, 'add', '.')
    git(root, 'commit', '-m', 'one')
    writeFileSync(join(root, name), 'export const x = 2\n')
    const out = changedOutput({ ref: 'HEAD', projectRoot: root })
    expect(out).toContain('a\\u202eb.ts')
    expect(out).not.toContain('\u202e')
  })
})
