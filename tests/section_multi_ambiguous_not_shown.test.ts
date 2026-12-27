// A section whose heading matched twice printed only its list of matches, so a child inside it must still print its own text. Provenance: HAND-DERIVED markdown.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runSectionCrossFile, runSectionMulti } from '../src/read_section.js'

const DOC = ['# Doc', '', '## Setup', 'first setup text', '', '### Install', 'install-body-marker', '', '## Setup', 'second setup text', ''].join('\n')
let root: string
let file: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-section-amb-'))
  file = join(root, 'doc.md')
  writeFileSync(file, DOC)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('a section that printed only its list of matches is not counted as shown', () => {
  it('section A,B prints the text of a child inside an ambiguous heading', () => {
    const { text, code } = runSectionMulti(file, file, ['Setup', 'Install'], { spec: `${file}::Setup,Install` })
    expect(code).toBe(0)
    expect(text).toContain('install-body-marker')
    expect(text).not.toContain('already included')
  })

  it('the cross-file form does the same', () => {
    const { text, code } = runSectionCrossFile(
      [{ file, symbol: 'Setup' }, { file, symbol: 'Install' }],
      { spec: `${file}::Setup,Install`, projectRoot: root },
    )
    expect(code).toBe(0)
    expect(text).toContain('install-body-marker')
    expect(text).not.toContain('already included')
  })

  it('a section whose text was printed still subsumes its child', () => {
    const doc = ['# Doc', '', '## Only', 'only text', '', '### Kid', 'kid-body-marker', ''].join('\n')
    const f = join(root, 'one.md')
    writeFileSync(f, doc)
    const { text } = runSectionMulti(f, f, ['Only', 'Kid'], { spec: `${f}::Only,Kid` })
    expect(text).toContain('already included')
  })
})
