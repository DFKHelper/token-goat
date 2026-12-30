import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRead } from '../src/read_commands.js'

// HAND-DERIVED from the rule under test: a name missing from the asked file with exactly one home in the project gets that home's body under the miss line; every other shape keeps the bare miss. A made-up credential shaped like a GitHub token (ghp_ plus 36 characters), not a real one.
const FAKE_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

const longBody = (name: string, lines: number): string => `export function ${name}(): number {\n${'  const x = 1\n'.repeat(lines)}  return 1\n}\n`

let base: string
let root: string
let elsewhere: string

function put(dir: string, rel: string, text: string): string {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  indexFileSync(normalizePath(file), globalDbPath())
  return file
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-miss-body-')))
  root = path.join(base, 'home')
  elsewhere = path.join(base, 'checkout2')
  for (const dir of [root, elsewhere]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p"}\n')
  }
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  put(root, 'src/asked.ts', 'export function present(): number {\n  return 1\n}\n')
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const read = (spec: string, json = false): { text: string; code: number } => runRead({ spec, projectRoot: root, ...(json ? { json: true } : {}) })

describe('a name missing from the asked file', () => {
  it('prints the miss line, then the one other body with its own path, and keeps exit 1', () => {
    put(root, 'src/home.ts', 'export function lonelyName(): number {\n  return 7\n}\n')
    const r = read('src/asked.ts::lonelyName')
    expect(r.code).toBe(1)
    expect(r.text.split('\n')[0]).toBe('Symbol "lonelyName" not found in "src/asked.ts"')
    expect(r.text).toContain('src/home.ts::lonelyName')
    expect(r.text).toContain('return 7')
    expect(r.text.indexOf('not found')).toBeLessThan(r.text.indexOf('return 7'))
  })

  it('prints no body when the name has two homes', () => {
    put(root, 'src/home_a.ts', 'export function twinName(): number {\n  return 71\n}\n')
    put(root, 'src/home_b.ts', 'export function twinName(): number {\n  return 72\n}\n')
    const r = read('src/asked.ts::twinName')
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('return 71')
    expect(r.text).not.toContain('return 72')
  })

  it('names but does not print a short body over 8,000 characters', () => {
    put(root, 'src/wide.ts', `export function wideName(): string {\n  return '${'y'.repeat(9000)}'\n}\n`)
    const r = read('src/asked.ts::wideName')
    expect(r.code).toBe(1)
    expect(r.text).toContain('src/wide.ts::wideName')
    expect(r.text).not.toContain('yyyy')
  })

  it('names but does not print a body over 80 lines', () => {
    put(root, 'src/big.ts', longBody('bigName', 85))
    const r = read('src/asked.ts::bigName')
    expect(r.code).toBe(1)
    expect(r.text).toContain('src/big.ts::bigName')
    expect(r.text).not.toContain('const x = 1')
  })

  it('prints no body that lives in another checkout', () => {
    put(elsewhere, 'src/far.ts', 'export function farName(): number {\n  return 99\n}\n')
    const r = read('src/asked.ts::farName')
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('return 99')
  })

  it('hands over the body of the asked file\'s own project by full path, never the current project\'s', () => {
    put(root, 'src/mine.ts', 'export function sharedName(): number {\n  return 1001\n}\n')
    put(elsewhere, 'src/asked2.ts', 'export function present2(): number {\n  return 2\n}\n')
    const theirs = put(elsewhere, 'src/theirs.ts', 'export function sharedName(): number {\n  return 2002\n}\n')
    const r = read(`${elsewhere.replace(/\\/g, '/')}/src/asked2.ts::sharedName`)
    expect(r.code).toBe(1)
    expect(r.text).toContain('return 2002')
    expect(r.text).toContain(normalizePath(theirs))
    expect(r.text).not.toContain('return 1001')
  })

  it('redacts a credential inside the handed-over body', () => {
    put(root, 'src/secret.ts', `export function keyHolder(): string {\n  return '${FAKE_TOKEN}'\n}\n`)
    const r = read('src/asked.ts::keyHolder')
    expect(r.code).toBe(1)
    expect(r.text).toContain('keyHolder')
    expect(r.text).toContain('return')
    expect(r.text).not.toContain(FAKE_TOKEN)
  })

  it('prints no body for a name found in no file', () => {
    const r = read('src/asked.ts::nowhereName')
    expect(r.code).toBe(1)
    expect(r.text).toBe('Symbol "nowhereName" not found in "src/asked.ts"\nTry: token-goat outline "src/asked.ts"')
  })

  it('keeps the missing-file line first', () => {
    put(root, 'src/home.ts', 'export function lonelyName(): number {\n  return 7\n}\n')
    const r = read('src/nope.ts::lonelyName')
    expect(r.code).toBe(1)
    expect(r.text.split('\n')[0]).toBe('File not found: "src/nope.ts"')
  })
})
