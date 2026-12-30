/** `section FILE::Zero#1` where `Zero` is a shortened form of `Zero maintenance` names the full heading instead of counting one occurrence, and a folder or an unreadable file is reported as unreadable, not as a file with no headings. Provenance: HAND-DERIVED. The document is invented here; the expected full heading is the one line in it that starts with `Zero`. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runSection } from '../src/read_section.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-section-ordinal-'))
  writeFileSync(join(dir, 'README.md'), ['# Title', '', '## Zero maintenance', '', 'body zero', ''].join('\n'))
  writeFileSync(join(dir, 'empty.md'), 'no headings here\n')
  mkdirSync(join(dir, 'folder'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('an ordinal on a shortened heading', () => {
  it('is refused and names the full heading', () => {
    const r = runSection({ spec: 'README.md::Zero#1', projectRoot: dir, suppressStat: true })
    expect(r.code).toBe(1)
    expect(r.text).toContain('Zero maintenance')
    expect(r.text).not.toContain('valid ordinals')
  })

  it('still reads the exact heading without an ordinal', () => {
    const r = runSection({ spec: 'README.md::Zero maintenance', projectRoot: dir, suppressStat: true })
    expect(r.code).toBe(0)
    expect(r.text).toContain('body zero')
  })
})

describe('a file that yields no headings', () => {
  it('says a folder could not be read', () => {
    const r = runSection({ spec: 'folder::Anything', projectRoot: dir, suppressStat: true })
    expect(r.code).toBe(1)
    expect(r.text).toContain('could not be read')
    expect(r.text).not.toContain('has no headings')
  })

  it('still says a readable file with no headings has none', () => {
    const r = runSection({ spec: 'empty.md::Anything', projectRoot: dir, suppressStat: true })
    expect(r.text).toContain('has no headings')
  })
})
