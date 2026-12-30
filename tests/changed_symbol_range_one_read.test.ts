/** `changed --symbol A..B` reads the range end's file texts with one `git cat-file --batch`, not one `git show` per changed file. Provenance: HAND-DERIVED. The repository is made in a temp folder by real git commands (31 files edited in the second commit, one deleted in it); the calls are counted at the same `runGit` the command uses, and the expected symbols follow from which function each edit touched. `git cat-file --batch` answers `<oid> <type> <size>` plus the content for an object and `<query> missing` otherwise (git-cat-file(1)). */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runChanged } from '../src/read_git.js'
import type { runGit as RunGit } from '../src/util.js'
import { parseCatFileBatch, readCatFileBatch } from '../src/claude_hidden_rules.js'

const gitCalls: string[][] = []
const failBatch = { on: false }

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<{ runGit: typeof RunGit }>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof RunGit>[1]) => {
      gitCalls.push(args)
      if (failBatch.on && args[0] === 'cat-file') return { stdout: '', stderr: 'cut short', exitCode: -1, unfinished: true }
      return actual.runGit(args, opts)
    },
  }
})

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  gitCalls.length = 0
  failBatch.on = false
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function body(n: string, ret: number): string {
  return `export function f${n}() {\n  return ${String(ret)}\n}\n\nexport function keep${n}() {\n  return 0\n}\n`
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

const isTextRead = (a: string[]): boolean => (a[0] === 'show' && (a[1] ?? '').includes(':')) || (a[0] === 'cat-file' && a.includes('--batch'))

describe('changed --symbol over a range reads the file texts with one git call', () => {
  it('31 changed files and a deleted one cost one batch read, and every touched symbol is still named', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-changed-onread-')))
    roots.push(root)
    git(root, 'init')
    git(root, 'config', 'user.email', 'test@test.com')
    git(root, 'config', 'user.name', 'Test')
    const names = Array.from({ length: 31 }, (_, i) => String(i).padStart(2, '0'))
    writeFileSync(join(root, 'a_deleted.ts'), 'export function gone() {\n  return 9\n}\n')
    for (const n of names) writeFileSync(join(root, `m${n}.ts`), body(n, 1))
    git(root, 'add', '.')
    git(root, 'commit', '-m', 'one')
    const first = git(root, 'rev-parse', 'HEAD')
    git(root, 'rm', '-q', 'a_deleted.ts')
    for (const n of names) writeFileSync(join(root, `m${n}.ts`), body(n, 2))
    git(root, 'commit', '-am', 'two')
    const second = git(root, 'rev-parse', 'HEAD')
    for (const n of names) indexFileSync(normalizePath(join(root, `m${n}.ts`)))
    gitCalls.length = 0
    const out = changedOutput({ ref: `${first}..${second}`, projectRoot: root, symbolMode: true })
    for (const n of names) {
      expect(out).toContain(`f${n} `)
      expect(out).not.toContain(`keep${n}`)
    }
    expect(gitCalls.filter(isTextRead).length).toBe(1)
  })
})

describe('a batch that fails keeps the index lines', () => {
  it('still names the changed symbols from the index, with no second attempt per file', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-changed-onread-')))
    roots.push(root)
    git(root, 'init')
    git(root, 'config', 'user.email', 'test@test.com')
    git(root, 'config', 'user.name', 'Test')
    writeFileSync(join(root, 'm.ts'), body('00', 1))
    git(root, 'add', '.')
    git(root, 'commit', '-m', 'one')
    const first = git(root, 'rev-parse', 'HEAD')
    writeFileSync(join(root, 'm.ts'), body('00', 2))
    git(root, 'commit', '-am', 'two')
    const second = git(root, 'rev-parse', 'HEAD')
    indexFileSync(normalizePath(join(root, 'm.ts')))
    failBatch.on = true
    gitCalls.length = 0
    const out = changedOutput({ ref: `${first}..${second}`, projectRoot: root, symbolMode: true })
    expect(out).toContain('f00 ')
    expect(out).not.toContain('keep00')
    expect(gitCalls.filter(isTextRead).length).toBe(1)
  })
})

describe('parseCatFileBatch', () => {
  // FORMAT-DERIVED: the answer layout is git-cat-file(1) "BATCH OUTPUT": `<oid> SP <type> SP <size> LF <contents> LF`, or `<object> SP missing LF`.
  const oid = 'a'.repeat(40)
  it('skips a missing answer and goes on reading the ones after it', () => {
    const out = `x:one missing\n${oid} blob 3\nabc\n${oid} blob 2\nhi\n`
    const got = parseCatFileBatch(out, ['x:one', 'x:two', 'x:three'])
    expect([...got.entries()]).toEqual([['x:two', 'abc'], ['x:three', 'hi']])
  })

  it('stops at an answer it cannot parse and keeps what it already read', () => {
    const out = `${oid} blob 3\nabc\nnot an answer\n${oid} blob 2\nhi\n`
    const got = parseCatFileBatch(out, ['a', 'b', 'c'])
    expect([...got.keys()]).toEqual(['a'])
  })

  it('does not hand back a tree as file text, and reads past it', () => {
    const out = `${oid} tree 4\nabcd\n${oid} blob 2\nhi\n`
    const got = parseCatFileBatch(out, ['dir', 'file'])
    expect([...got.entries()]).toEqual([['file', 'hi']])
  })

  it('stops when a size does not land on a line end', () => {
    const got = parseCatFileBatch(`${oid} blob 9\nabc\n`, ['a'])
    expect(got.size).toBe(0)
  })
})

describe('readCatFileBatch', () => {
  // HAND-DERIVED: the fake runner answers in git-cat-file(1) layout from raw bytes and hands back stdout decoded as UTF-8, as runGit does, so 0xE9 grows to three bytes.
  const oid = 'b'.repeat(40)
  const fake = (blobs: Record<string, Buffer>, calls: string[][]) => (input: string) => {
    const asked = input.trim().split('\n')
    calls.push(asked)
    const parts: Buffer[] = []
    for (const q of asked) parts.push(Buffer.concat([Buffer.from(`${oid} blob ${String((blobs[q] as Buffer).length)}\n`), blobs[q] as Buffer, Buffer.from('\n')]))
    return { exitCode: 0, stdout: Buffer.concat(parts).toString('utf8') }
  }
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78])

  it('runs again from the file after one that is not UTF-8, and leaves that one out', () => {
    const calls: string[][] = []
    const got = readCatFileBatch(['l', 'p', 'q'], fake({ l: latin, p: Buffer.from('one\ntwo'), q: Buffer.from('three') }, calls))
    expect([...got.entries()]).toEqual([['p', 'one\ntwo'], ['q', 'three']])
    expect(calls).toEqual([['l', 'p', 'q'], ['p', 'q']])
  })

  it('takes one run when every file is UTF-8, and stays within its run bound otherwise', () => {
    const calls: string[][] = []
    readCatFileBatch(['p', 'q'], fake({ p: Buffer.from('a\nb'), q: Buffer.from('c') }, calls))
    expect(calls.length).toBe(1)
    const many = Array.from({ length: 20 }, (_, i) => `l${String(i)}`)
    const calls2: string[][] = []
    readCatFileBatch(many, fake(Object.fromEntries(many.map((q) => [q, latin])), calls2))
    expect(calls2.length).toBe(8)
  })
})

describe('a file that is not UTF-8 in the range', () => {
  // HAND-DERIVED: a_latin.ts holds the Latin-1 byte 0xE9, which is not UTF-8, so its decoded text is longer than its size in the batch answer; m.ts is edited on disk after the range end so the index's lines for `fm` (23 onward) differ from the range end's (3 onward).
  it('still reads the files after it as the range end holds them', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-changed-latin-')))
    roots.push(root)
    git(root, 'init')
    git(root, 'config', 'user.email', 'test@test.com')
    git(root, 'config', 'user.name', 'Test')
    const latin = (n: number): Buffer => Buffer.concat([Buffer.from('// caf'), Buffer.from([0xe9]), Buffer.from(`\nexport function la() {\n  return ${String(n)}\n}\n`)])
    const mText = (n: number): string => `// one\n// two\nexport function fm() {\n  return ${String(n)}\n}\n`
    writeFileSync(join(root, 'a_latin.ts'), latin(1))
    writeFileSync(join(root, 'm.ts'), mText(1))
    git(root, 'add', '.')
    git(root, 'commit', '-m', 'one')
    const first = git(root, 'rev-parse', 'HEAD')
    writeFileSync(join(root, 'a_latin.ts'), latin(2))
    writeFileSync(join(root, 'm.ts'), mText(2))
    git(root, 'commit', '-am', 'two')
    const second = git(root, 'rev-parse', 'HEAD')
    writeFileSync(join(root, 'm.ts'), `${'// pad\n'.repeat(20)}${mText(2)}`)
    indexFileSync(normalizePath(join(root, 'm.ts')))
    gitCalls.length = 0
    const out = changedOutput({ ref: `${first}..${second}`, projectRoot: root, symbolMode: true })
    expect(out).toContain('fm (function)')
  })
})
