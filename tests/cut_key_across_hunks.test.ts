/** A private key spread over three hunks of one file: BEGIN in the first, only key body in the second, END in the third. The middle hunk holds no marker, so it must be hidden by the open BEGIN before it and the END after it. Provenance: HAND-DERIVED synthetic key; markers are built from parts; the git output is a CAPTURE of real git on a scratch repo. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { redactDiffHunks } from '../src/fence_cap.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runDiff, runLog } from '../src/read_git.js'

const BEGIN = '-----BEGIN RSA PRIVATE ' + 'KEY-----'
const END = '-----END RSA PRIVATE ' + 'KEY-----'
const body = (tag: string, i: number): string => `${tag}${i}`.padEnd(64, 'A')

function capture(fn: () => void): string {
  let stdout = ''
  const origOut = process.stdout.write.bind(process.stdout)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(process.stdout as any).write = (s: string) => { stdout += s; return true }
  try {
    fn()
  } finally {
    process.stdout.write = origOut
  }
  return stdout
}

const git = (args: string[], cwd: string): void => { execFileSync('git', args, { cwd, stdio: 'ignore' }) }

describe('redactDiffHunks: a key over three hunks of one file', () => {
  const hunk = (header: string, lines: string[]): string[] => [header, ...lines]
  const fileHead = ['diff --git a/k.ts b/k.ts', '--- a/k.ts', '+++ b/k.ts']

  it('hides the middle hunk, keeps every header', () => {
    const diff = [
      ...fileHead,
      ...hunk('@@ -1,3 +1,3 @@ h1', [` '${BEGIN}',`, `-  '${body('OLDA', 1)}',`, `+  '${body('NEWA', 1)}',`]),
      ...hunk('@@ -20,3 +20,3 @@ h2', [`   '${body('CTXM', 1)}',`, `-  '${body('OLDM', 1)}',`, `+  '${body('NEWM', 1)}',`]),
      ...hunk('@@ -39,3 +39,3 @@ h3', [`-  '${body('OLDZ', 1)}',`, `+  '${body('NEWZ', 1)}',`, ` '${END}',`]),
    ].join('\n')
    const out = redactDiffHunks(diff)
    for (const needle of ['OLDA', 'NEWA', 'CTXM', 'OLDM', 'NEWM', 'OLDZ', 'NEWZ', 'BEGIN RSA', 'END RSA']) expect(out).not.toContain(needle)
    for (const header of ['@@ -1,3 +1,3 @@ h1', '@@ -20,3 +20,3 @@ h2', '@@ -39,3 +39,3 @@ h3', 'diff --git a/k.ts b/k.ts']) expect(out).toContain(header)
  })

  it('a lone BEGIN with no END later still hides only its own hunk', () => {
    const diff = [
      ...fileHead,
      ...hunk('@@ -1,2 +1,2 @@ h1', [` '${BEGIN}',`, `+  '${body('NEWA', 1)}',`]),
      ...hunk('@@ -20,2 +20,2 @@ h2', [' clean_context_line', '+MIDDLE_CLEAN_ADDITION']),
    ].join('\n')
    const out = redactDiffHunks(diff)
    expect(out).not.toContain('NEWA')
    expect(out).toContain('MIDDLE_CLEAN_ADDITION')
  })

  it('never crosses a diff --git line', () => {
    const diff = [
      ...fileHead,
      ...hunk('@@ -1,2 +1,2 @@ a1', [` '${BEGIN}',`, `+  '${body('NEWA', 1)}',`]),
      'diff --git a/o.ts b/o.ts',
      '--- a/o.ts',
      '+++ b/o.ts',
      ...hunk('@@ -1,2 +1,2 @@ b1', [' other_clean', '+OTHER_FILE_FIRST_HUNK']),
      ...hunk('@@ -9,2 +9,2 @@ b2', [`-  '${body('OLDZ', 1)}',`, ` '${END}',`]),
    ].join('\n')
    const out = redactDiffHunks(diff)
    expect(out).toContain('OTHER_FILE_FIRST_HUNK')
    expect(out).not.toContain('NEWA')
  })
})

describe('runDiff and runLog over a key spread across three hunks', () => {
  let root = ''
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true })
    root = ''
  })

  function src(tag: string): string {
    const keyLines = [`  '${BEGIN}', // ${tag}`, ...Array.from({ length: 40 }, (_, i) => `  '${body(i === 20 ? tag : 'SAME', i)}',`), `  '${END}', // ${tag}`]
    return ['export function bigFn(): string[] {', '  return [', ...keyLines, '  ]', '}'].join('\n') + '\n'
  }

  function repo(author?: string, commitSecond = true): string {
    root = mkdtempSync(join(tmpdir(), 'tg-3hunk-'))
    git(['init'], root)
    git(['config', 'user.email', 'test@example.com'], root)
    git(['config', 'user.name', 'Test'], root)
    const file = join(root, 'k.ts')
    writeFileSync(file, src('OLDTAG'))
    git(['add', 'k.ts'], root)
    git(['commit', '-m', 'first'], root)
    indexFileSync(normalizePath(file))
    writeFileSync(file, src('NEWTAG'))
    if (!commitSecond) return file
    git(['add', 'k.ts'], root)
    git(['commit', '-m', 'second', ...(author === undefined ? [] : ['--author', author])], root)
    return file
  }

  const needles = ['OLDTAG20', 'NEWTAG20', 'BEGIN RSA']

  it('runDiff text hides the middle hunk', () => {
    const file = repo(undefined, false)
    const out = capture(() => { expect(runDiff({ spec: `${file}::bigFn`, projectRoot: root })).toBe(0) })
    for (const n of needles) expect(out).not.toContain(n)
  })

  it('runLog text and json hide the middle hunk', () => {
    const file = repo()
    for (const json of [false, true]) {
      const out = capture(() => { expect(runLog({ spec: `${file}::bigFn`, projectRoot: root, json })).toBe(0) })
      for (const n of needles) expect(out).not.toContain(n)
      expect(out).toContain('second')
    }
  })

  it('runLog json redacts the author on its own', () => {
    const file = repo(`${BEGIN} <a@example.com>`)
    const out = capture(() => { expect(runLog({ spec: `${file}::bigFn`, projectRoot: root, json: true })).toBe(0) })
    expect(out).not.toContain('BEGIN RSA')
    expect(out).toContain('first')
  })
})
