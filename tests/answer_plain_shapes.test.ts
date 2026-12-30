/** `answer` accepts three plain question shapes (a trailing kind word, `name in path`, `where is X defined and ...`) and no longer reads `better` inside a package name as a judgement word. Fixtures are HAND-DERIVED: names and files are invented here and the expected lines are computed from the questions, not from the router. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { classify, isJudgementQuestion, normalizeSubject, runAnswer, runAnswerAsync } from '../src/answer_router.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

let root: string
let origCwd: string
let stdout: string
let stderr: string

function indexed(rel: string, body: string): void {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body)
  indexFileSync(normalizePath(file))
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-answer-shapes-')))
  origCwd = process.cwd()
  process.chdir(root)
  indexed('scripts/shape_a.ts', 'export function zzShapeFn(): number {\n  return 1\n}\n')
  indexed('src/shape_b.ts', 'export function zzShapeFn(): number {\n  return 2\n}\n')
  indexed('src/shape_d.ts', "import { zzShapeUser } from './shape_c.js'\nexport function zzShapeTop(): number {\n  return zzShapeUser()\n}\n")
  indexed('src/shape_c.ts', "import { zzShapeFn } from '../scripts/shape_a.js'\nexport function zzShapeUser(): number {\n  return zzShapeFn()\n}\n")
  stdout = ''
  stderr = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('a trailing kind word', () => {
  it('drops function, class and method after one name', () => {
    expect(normalizeSubject('the zzShapeFn function')).toBe('zzShapeFn')
    expect(normalizeSubject('zzShapeFn class')).toBe('zzShapeFn')
    expect(normalizeSubject('zzShapeFn method')).toBe('zzShapeFn')
  })

  it('keeps a multi-word subject and a bare kind word', () => {
    expect(normalizeSubject('my big function')).toBe('my big function')
    expect(normalizeSubject('function')).toBe('function')
  })

  it('answers who calls the named function', () => {
    const code = runAnswer({ question: 'who calls the zzShapeUser function' })
    expect(stderr).not.toContain('cannot answer')
    expect(code).toBe(0)
  })
})

describe('name in path', () => {
  it('answers `where is name in path defined` with the one named definition', () => {
    const code = runAnswer({ question: 'where is zzShapeFn in scripts/shape_a.ts defined' })
    expect(code).toBe(0)
    expect(stdout.split('\n')[0]).toBe('via: token-goat symbol zzShapeFn -p --exclude-vendored --file scripts/shape_a.ts')
    expect(stdout).not.toContain('shape_b.ts')
  })

  it('leaves `name in other` alone when the second part is not an indexed file', () => {
    const code = runAnswer({ question: 'where is zzShapeFn in nowhere/none.ts defined' })
    expect(code).not.toBe(0)
    expect(stderr).toContain('cannot answer')
  })

  it('still lists every definition of a bare name', () => {
    const code = runAnswer({ question: 'where is zzShapeFn defined' })
    expect(code).toBe(0)
    expect(stdout).toContain('shape_a.ts')
    expect(stdout).toContain('shape_b.ts')
    expect(stdout).not.toContain('--file')
  })
})

describe('where is X defined and a second thing', () => {
  it('answers the first part and names the command for the second in one line', () => {
    const code = runAnswer({ question: 'where is zzShapeUser defined and what calls it' })
    expect(code).toBe(0)
    const lines = stdout.split('\n')
    expect(lines[0]).toBe('via: token-goat symbol zzShapeUser -p --exclude-vendored')
    expect(lines[1]).toBe('also asked: token-goat answer "what calls zzShapeUser"')
  })

  it('still refuses when the name does not resolve', () => {
    const code = runAnswer({ question: 'where is zzNoSuchShape defined and what calls it' })
    expect(code).not.toBe(0)
    expect(stdout).not.toContain('also asked')
  })
})

describe('a judgement word inside a name', () => {
  it('does not treat better-sqlite3 as a judgement question', async () => {
    expect(isJudgementQuestion('what imports better-sqlite3')).toBe(false)
    expect(classify('what imports better-sqlite3')).toEqual({ intent: 'importers', subject: 'better-sqlite3' })
    await runAnswerAsync({ question: 'what imports better-sqlite3' })
    expect(stderr).not.toContain('judgement')
  })

  it('does not read a dotted or quoted name as a judgement word', () => {
    expect(isJudgementQuestion('where is "best" defined')).toBe(false)
    expect(isJudgementQuestion('where is utils.safe defined')).toBe(false)
  })

  it('still refuses a question that asks which is better', () => {
    expect(isJudgementQuestion('which of these two is better')).toBe(true)
    expect(isJudgementQuestion('is zzShapeFn better than zzShapeUser')).toBe(true)
    expect(isJudgementQuestion('what is the best approach')).toBe(true)
  })
})
