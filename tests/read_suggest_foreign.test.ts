/** What formatCrossFileLead (src/read_suggest.ts) leads to when the asked file belongs to another project than the current one, and the order of its near names. Every expectation is HAND-DERIVED from the tree built below: project `home` and project `other` both define `sharedHelperName`, and the asked file lies in `other`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { formatCrossFileLead } from '../src/read_suggest.js'

let base: string
let home: string
let other: string

function put(root: string, rel: string, body: string): string {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body, 'utf8')
  return file
}

const slash = (p: string): string => p.replace(/\\/g, '/')

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-rs-foreign-')))
  home = join(base, 'home')
  other = join(base, 'other')
  put(home, 'package.json', '{"name":"home"}\n')
  put(other, 'package.json', '{"name":"other"}\n')
  indexFileSync(normalizePath(put(home, 'src/home_shared.ts', 'export function sharedHelperName(): number {\n  return 1\n}\n')))
  indexFileSync(normalizePath(put(other, 'src/other_shared.ts', 'export function sharedHelperName(): number {\n  return 2\n}\n')))
  indexFileSync(normalizePath(put(other, 'src/other_near.ts', 'export function otherNearThings(): number {\n  return 3\n}\n')))
  indexFileSync(normalizePath(put(home, 'src/a_far.ts', 'export function ahandleThinz(): number {\n  return 4\n}\n')))
  indexFileSync(normalizePath(put(home, 'src/z_close.ts', 'export function handleThings(): number {\n  return 5\n}\n')))
})

afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('an asked file of another project', () => {
  it('leads to the project of the asked file, by full path', () => {
    const lead = formatCrossFileLead('read', 'sharedHelperName', join(other, 'src', 'gone.ts'), home)
    expect(lead).toHaveLength(2)
    expect(lead[0]?.toLowerCase()).toBe(`"sharedhelpername" is defined in ${slash(join(other, 'src', 'other_shared.ts'))}`.toLowerCase())
    expect(lead[1]?.toLowerCase()).toBe(`  - token-goat read "${slash(join(other, 'src', 'other_shared.ts'))}::sharedHelperName"`.toLowerCase())
  })

  it('names nothing of the current project for a near name of the other project', () => {
    const lead = formatCrossFileLead('read', 'otherNearThing', join(other, 'src', 'gone.ts'), home)
    expect(lead.join('\n')).toContain('otherNearThings')
    expect(lead.join('\n')).not.toContain('home_shared')
  })

  it('keeps a relative lead for an asked file of the current project (the control)', () => {
    expect(formatCrossFileLead('read', 'sharedHelperName', 'src/gone.ts', home)).toEqual([
      '"sharedHelperName" is defined in src/home_shared.ts',
      '  - token-goat read "src/home_shared.ts::sharedHelperName"',
    ])
  })
})

describe('near names are offered closest first', () => {
  it('puts the one-edit name before a two-edit name that sorts earlier by file', () => {
    const lead = formatCrossFileLead('read', 'handleThing', 'src/gone.ts', home)
    expect(lead[0]).toBe('Did you mean:')
    expect(lead[1]).toContain('handleThings')
    expect(lead[2]).toContain('ahandleThinz')
  })
})
