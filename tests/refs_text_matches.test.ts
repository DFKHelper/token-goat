/** `refs` on a name with no recorded reference that another symbol's body still names as text. The fixture is HAND-DERIVED: a name inside a string literal is never a reference row (the index records identifiers in value position), so it is the shape of a use the index cannot see. Runs the built bundle on a scratch project. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'

let project: string

function tg(...args: string[]): { status: number | null; text: string } {
  const res = spawnSync(process.execPath, [BUNDLE, ...args], { cwd: project, encoding: 'utf8' })
  return { status: res.status, text: `${res.stdout ?? ''}\n${res.stderr ?? ''}` }
}

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'tg-refs-text-'))
  mkdirSync(join(project, 'src'))
  writeFileSync(join(project, 'src', 'defs.ts'), [
    'export function namedInStringZq(): number { return 1 }',
    'export function namedInCommentZq(): number { return 2 }',
    'export function neverNamedZq(): number { return 3 }',
    'export function namedEverywhereZq(): number { return 4 }',
    '',
  ].join('\n'))
  writeFileSync(join(project, 'src', 'table.ts'), [
    'export function tableZq(): string[] {',
    "  return ['namedInStringZq']",
    '}',
    '// namedInCommentZq is only mentioned here',
    'export function noteZq(): number {',
    '  // namedInCommentZq again, in a comment',
    '  return 0',
    '}',
    '',
  ].join('\n'))
  const many = Array.from({ length: 8 }, (_, i) => `export function user${i}Zq(): string { return 'namedEverywhereZq' }`)
  writeFileSync(join(project, 'src', 'many.ts'), `${many.join('\n')}\n`)
  const indexed = tg('index', '--walk')
  expect(indexed.status, `the fixture must index or every row below is vacuous: ${indexed.text}`).toBe(0)
  expect(tg('outline', 'src/table.ts').text, 'the fixture must be in the index').toContain('tableZq')
})

afterAll(() => {
  if (project !== undefined) rmSync(project, { recursive: true, force: true })
})

describe('refs: a name with no reference row that other code names as text', () => {
  it('says where the name appears, that these are text matches and that the exit code is unchanged', () => {
    const r = tg('refs', 'namedInStringZq')
    expect(r.status).toBe(1)
    expect(r.text).toContain('No references found for "namedInStringZq"')
    expect(r.text).toContain('src/table.ts:2')
    expect(r.text).toContain('text matches, not recorded references')
  })

  it('does not count a name that only a comment mentions', () => {
    const r = tg('refs', 'namedInCommentZq')
    expect(r.status).toBe(1)
    expect(r.text).toContain('No references found for "namedInCommentZq"')
    expect(r.text).not.toContain('text matches')
  })

  it('leaves the answer for a name that appears nowhere as it was', () => {
    const r = tg('refs', 'neverNamedZq')
    expect(r.status).toBe(1)
    expect(r.text).toContain('No references found for "neverNamedZq"')
    expect(r.text).not.toContain('text matches')
  })

  it('shows at most five places and counts the rest', () => {
    const r = tg('refs', 'namedEverywhereZq')
    expect(r.status).toBe(1)
    expect(r.text.match(/src\/many\.ts:\d+/g)).toHaveLength(5)
    expect(r.text).toContain('3 more')
  })
})
