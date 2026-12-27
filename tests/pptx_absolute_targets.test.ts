// FORMAT-DERIVED: ECMA-376 Part 2 (Open Packaging Conventions) 9.3.2: a relationship Target that starts with a slash is a part name from the package root, not relative to the source part; the Open XML SDK writes slide and notes targets that way. The decks are built by buildPptxFixture and then have each Target rewritten to that absolute form.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { pptxNotesText, pptxOutline } from '../src/pptx_extract.js'
import { buildPptxFixture } from './helpers/ooxml_fixtures.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pptx-abs-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const SLIDES = [{ title: 'A first' }, { title: 'B second', notes: 'speaker note for B' }, { title: 'C third' }]

/** A deck shown in the order B, A, C whose targets are rewritten by `rewrite`; returns the file path. */
function deckWith(name: string, rewrite: (entry: string, xml: string) => string): string {
  const files = unzipSync(buildPptxFixture(SLIDES, [2, 1, 3]))
  for (const [entry, bytes] of Object.entries(files)) {
    if (entry.endsWith('.rels')) files[entry] = strToU8(rewrite(entry, strFromU8(bytes)))
  }
  const file = path.join(dir, name)
  fs.writeFileSync(file, zipSync(files))
  return file
}

describe('pptx relationship targets that start at the package root', () => {
  it('follows absolute slide targets into display order', async () => {
    const file = deckWith('all-absolute.pptx', (entry, xml) => (entry === 'ppt/_rels/presentation.xml.rels' ? xml.replace(/Target="slides\//g, 'Target="/ppt/slides/') : xml))
    expect((await pptxOutline(file)).map((s) => s.title)).toEqual(['B second', 'A first', 'C third'])
  })

  it('keeps every slide when only some targets are absolute', async () => {
    const file = deckWith('mixed.pptx', (entry, xml) => (entry === 'ppt/_rels/presentation.xml.rels' ? xml.replace('Target="slides/slide2.xml"', 'Target="/ppt/slides/slide2.xml"') : xml))
    expect((await pptxOutline(file)).map((s) => s.title)).toEqual(['B second', 'A first', 'C third'])
  })

  it('reads the notes of a slide whose notes target is absolute', async () => {
    const file = deckWith('notes.pptx', (entry, xml) => (entry.startsWith('ppt/slides/_rels/') ? xml.replace('Target="../notesSlides/', 'Target="/ppt/notesSlides/') : xml))
    expect(await pptxNotesText(file, 1)).toContain('speaker note for B')
  })

  it('still resolves relative targets (slides/ and ../ forms) as before', async () => {
    const file = deckWith('relative.pptx', (_entry, xml) => xml)
    expect((await pptxOutline(file)).map((s) => s.title)).toEqual(['B second', 'A first', 'C third'])
    expect(await pptxNotesText(file, 1)).toContain('speaker note for B')
  })
})
