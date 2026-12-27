/** A program that asked for JSON cannot read a sentence: every empty or bare-path answer under --json is a JSON document. FIXTURE PROVENANCE: HAND-DERIVED, small source files written here; the expected envelope shapes are the ones the populated branches of the same commands print. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runRead } from '../src/read_commands.js'
import { runConfigGet, runExports, runImports } from '../src/read_inspect.js'
import { runDiff, runLog } from '../src/read_git.js'
import { runRefs } from '../src/read_refs.js'

let dir: string
let origCwd: string

beforeEach(() => {
  origCwd = process.cwd()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-json-answers-')))
  process.chdir(dir)
})

afterEach(() => {
  process.chdir(origCwd)
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function git(args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
}

function makeRepo(): void {
  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  git(['config', 'core.autocrlf', 'false'])
}

describe('--json answers are JSON when there is nothing to list', () => {
  it('exports on a file with no exports prints an empty list', () => {
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'const hidden = 1\n')
    const r = run(() => runExports({ file: 'plain.ts', json: true, projectRoot: dir }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual([])
  })

  it('imports on a file with no imports prints the empty envelope', () => {
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'const hidden = 1\n')
    const r = run(() => runImports({ file: 'plain.ts', json: true, projectRoot: dir }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ items: [], truncated: false, totalCount: 0 })
  })

  it('exports and imports without --json keep their sentence', () => {
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'const hidden = 1\n')
    expect(run(() => runExports({ file: 'plain.ts', projectRoot: dir })).stdout).toContain('No exported symbols found')
    expect(run(() => runImports({ file: 'plain.ts', projectRoot: dir })).stdout).toContain('No imports found')
  })

  it('read on a bare path wraps the file text under the field names the symbol form uses', () => {
    fs.writeFileSync(path.join(dir, 'note.txt'), 'hello world\n')
    const r = runRead({ spec: 'note.txt', json: true, projectRoot: dir })
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.text) as { filePath: string; body: string }
    expect(doc.body).toContain('hello world')
    expect(doc.filePath).toContain('note.txt')
  })

  it('read on a bare path without --json still prints the raw text', () => {
    fs.writeFileSync(path.join(dir, 'note.txt'), 'hello world\n')
    expect(runRead({ spec: 'note.txt', projectRoot: dir }).text).toBe('hello world\n')
  })

  it('diff on an unchanged symbol prints an empty hunk list', () => {
    makeRepo()
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(file, 'export function stableFn(): number {\n  return 1\n}\n')
    git(['add', 'a.ts'])
    git(['commit', '-m', 'initial'])
    indexFileSync(file, globalDbPath())
    const r = run(() => runDiff({ spec: `${file}::stableFn`, projectRoot: dir, json: true }))
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as { symbol: string; hunks: unknown[]; totalCount: number }
    expect(doc.symbol).toBe('stableFn')
    expect(doc.hunks).toEqual([])
    expect(doc.totalCount).toBe(0)
    expect(run(() => runDiff({ spec: `${file}::stableFn`, projectRoot: dir })).stdout).toBe('No changes to "stableFn" in "a.ts".\n')
  })

  it('diff on a symbol the changes do not touch prints an empty hunk list', () => {
    makeRepo()
    const file = path.join(dir, 'a.ts')
    const head = 'export function stableFn(): number {\n  return 1\n}\n\n'
    fs.writeFileSync(file, `${head}export function movingFn(): number {\n  return 2\n}\n`)
    git(['add', 'a.ts'])
    git(['commit', '-m', 'initial'])
    indexFileSync(file, globalDbPath())
    fs.writeFileSync(file, `${head}export function movingFn(): number {\n  return 3\n}\n`)
    const r = run(() => runDiff({ spec: `${file}::stableFn`, projectRoot: dir, json: true }))
    expect(r.code).toBe(0)
    expect((JSON.parse(r.stdout) as { hunks: unknown[] }).hunks).toEqual([])
  })

  it('log on a symbol with no history prints an empty commit list', () => {
    makeRepo()
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(file, 'export function oldFn(): number {\n  return 1\n}\n')
    git(['add', 'a.ts'])
    git(['commit', '-m', 'initial'])
    indexFileSync(file, globalDbPath())
    const r = run(() => runLog({ spec: `${file}::oldFn`, projectRoot: dir, json: true, maxCount: 0 }))
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as { symbol: string; commits: unknown[]; totalCount: number }
    expect(doc.symbol).toBe('oldFn')
    expect(doc.commits).toEqual([])
    expect(doc.totalCount).toBe(0)
  })
})

describe('refs with several names gives the single form its reason', () => {
  it('says no references were found, not that an indexed method is missing', () => {
    const src = ['export class Circle {', '  area(): number { return 3 }', '}', 'export class Square {', '  area(): number { return 4 }', '}', ''].join('\n')
    fs.writeFileSync(path.join(dir, 'shapes.ts'), src)
    indexFileSync(path.join(dir, 'shapes.ts'), globalDbPath())
    const one = run(() => runRefs({ spec: 'shapes.ts::Circle.area', projectRoot: dir, json: true }))
    const many = run(() => runRefs({ spec: 'shapes.ts::Circle.area,Square.area', projectRoot: dir, json: true }))
    expect(one.stderr).not.toContain('Symbol not found')
    expect(many.stdout).not.toContain('Symbol not found')
    expect(many.stderr).not.toContain('Symbol not found')
    expect(many.stdout).toContain('No references found')
  })
})

describe('config-get on an INI value', () => {
  function get(line: string, key: string, name = 'app.ini'): string {
    fs.writeFileSync(path.join(dir, name), `${line}\n`)
    return run(() => runConfigGet({ file: name, key })).stdout.trim()
  }

  it('keeps a semicolon inside a connection string', () => {
    expect(get('conn=Server=db;Database=app', 'conn')).toBe('Server=db;Database=app')
  })

  it('keeps a colour that starts with a hash, with or without a space after the equals sign', () => {
    expect(get('color=#ff0000', 'color')).toBe('#ff0000')
    expect(get('color = #ff0000', 'color')).toBe('#ff0000')
  })

  it('still cuts a comment that follows white space', () => {
    expect(get('port = 80 ; the port', 'port')).toBe('80')
    expect(get('port = 80 # the port', 'port')).toBe('80')
  })

  it('treats a marker after the equals sign and white space as a comment when white space follows it', () => {
    expect(get('empty = # nothing here', 'empty')).toBe('')
  })

  it('keeps the present cut in git config files', () => {
    expect(get('[user]\nname=Bob;Smith', 'user.name', '.gitconfig')).toBe('Bob')
  })

  it('keeps a quoted value with a marker inside', () => {
    expect(get('name = "a;b"', 'name')).toBe('a;b')
  })
})
