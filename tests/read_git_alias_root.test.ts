/** End-to-end regression for a project root reached through a link (a junction on Windows, a directory symlink on POSIX). The CI runners reach their temp folder through a short name (RUNNER~1) or a link (/var to /private/var), so the path the index stores and the path the project root is given can spell the same file differently. `diff` and `log` at a revision must answer the same through either spelling. Drives the real git repo, the real index and the real run* functions, no injected callbacks. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff, runLog } from '../src/read_git.js'

/** Capture stdout/stderr for a function call, same pattern as read_commands_diff_e2e.test.ts. */
function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const origOut = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stderr as any).write = (s: string) => { stderr += s; return true }
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stdout as any).write = origOut
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(process.stderr as any).write = origErr
  }
}

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

/** The output names the file under the spelling it was asked with, so each spelling of the root is replaced by one marker before comparing. */
function moduloRoot(s: string, real: string, link: string): string {
  const forward = (p: string): string => p.replace(/\\/g, '/')
  return forward(s).split(forward(real)).join('<root>').split(forward(link)).join('<root>')
}

const V1 = 'export function fn(): number {\n  return 1\n}\n'
const V2 = 'export function fn(): number {\n  return 2\n}\n'

describe('project root reached through a link (real git repo + real index)', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const done of cleanups.splice(0)) done()
  })

  /** A repo with two commits (`fn` returns 1, then 2), a file added in the last commit, the index taken, and an uncommitted edit. Returns the real root and a link to it. */
  function fixture(): { real: string; link: string } {
    const parent = mkdtempSync(join(tmpdir(), 'tg-alias-root-'))
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }))
    const real = join(parent, 'repo')
    mkdirSync(real)
    const link = join(parent, 'alias')
    symlinkSync(real, link, 'junction')
    git(['init'], real)
    git(['config', 'user.email', 'test@example.com'], real)
    git(['config', 'user.name', 'Test'], real)
    writeFileSync(join(real, 'a.ts'), V1)
    git(['add', 'a.ts'], real)
    git(['commit', '-m', 'v1'], real)
    writeFileSync(join(real, 'a.ts'), V2)
    writeFileSync(join(real, 'added.ts'), V2)
    git(['add', 'a.ts', 'added.ts'], real)
    git(['commit', '-m', 'v2'], real)
    indexFileSync(normalizePath(join(real, 'a.ts')))
    indexFileSync(normalizePath(join(real, 'added.ts')))
    writeFileSync(join(real, 'a.ts'), V2.replace('return 2', 'return 3'))
    return { real, link }
  }

  // The file is named through one spelling and the project root through the other: each side of the pair is a real way a user or a host reaches the project.
  const spellings: Array<[string, 'real' | 'link', 'real' | 'link']> = [
    ['file through the real path, root through the link', 'real', 'link'],
    ['file through the link, root through the real path', 'link', 'real'],
  ]

  for (const [label, fileVia, rootVia] of spellings) {
    it(`diff at a revision answers as the real path does: ${label}`, () => {
      const { real, link } = fixture()
      const pick = (which: 'real' | 'link') => (which === 'real' ? real : link)
      const spec = `${join(pick(fileVia), 'a.ts')}::fn`
      const viaReal = capture(() => runDiff({ spec, ref: 'HEAD~1', projectRoot: real }))
      const viaPair = capture(() => runDiff({ spec, ref: 'HEAD~1', projectRoot: pick(rootVia) }))
      expect(viaPair.code).toBe(0)
      expect(viaPair.stdout).toContain('return 3')
      expect(moduloRoot(viaPair.stdout, real, link)).toBe(moduloRoot(viaReal.stdout, real, link))
    })

    it(`plain diff of the working tree answers as the real path does: ${label}`, () => {
      const { real, link } = fixture()
      const pick = (which: 'real' | 'link') => (which === 'real' ? real : link)
      const spec = `${join(pick(fileVia), 'a.ts')}::fn`
      const viaReal = capture(() => runDiff({ spec, projectRoot: real }))
      const viaPair = capture(() => runDiff({ spec, projectRoot: pick(rootVia) }))
      expect(viaPair.code).toBe(0)
      expect(viaPair.stdout).toContain('return 3')
      expect(moduloRoot(viaPair.stdout, real, link)).toBe(moduloRoot(viaReal.stdout, real, link))
    })

    it(`log at a revision answers as the real path does: ${label}`, () => {
      const { real, link } = fixture()
      const pick = (which: 'real' | 'link') => (which === 'real' ? real : link)
      const spec = `${join(pick(fileVia), 'a.ts')}::fn`
      const viaReal = capture(() => runLog({ spec, ref: 'HEAD~1', projectRoot: real }))
      const viaPair = capture(() => runLog({ spec, ref: 'HEAD~1', projectRoot: pick(rootVia) }))
      expect(viaPair.code).toBe(0)
      expect(moduloRoot(viaPair.stdout, real, link)).toBe(moduloRoot(viaReal.stdout, real, link))
    })
  }

  // added.ts is first committed in HEAD, so `log` at HEAD~1 must read the symbol from a revision that has no such file.
  it('still answers "does not exist" with exit 1 for a file absent at the revision, through a link', () => {
    const { real, link } = fixture()
    for (const [spec, root] of [[join(link, 'added.ts'), link], [join(real, 'added.ts'), real], [join(link, 'added.ts'), real]]) {
      const res = capture(() => runLog({ spec: `${spec}::fn`, ref: 'HEAD~1', projectRoot: root }))
      expect(res.stdout).toBe('')
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('does not exist at')
    }
  })

  // A link inside the project that points outside it is not a way to read outside files at a revision: the target resolves outside the root, so the path is refused as absent.
  it('refuses a link inside the project that points outside it, at a revision', () => {
    const { real, link } = fixture()
    const outside = mkdtempSync(join(tmpdir(), 'tg-alias-outside-'))
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }))
    writeFileSync(join(outside, 'a.ts'), V1)
    symlinkSync(outside, join(real, 'escape'), 'junction')
    const res = capture(() => runLog({ spec: `${join(link, 'escape', 'a.ts')}::fn`, ref: 'HEAD~1', projectRoot: link }))
    expect(res.stdout).toBe('')
    expect(res.code).toBe(1)
    expect(res.stderr).toContain('does not exist at')
  })
})
