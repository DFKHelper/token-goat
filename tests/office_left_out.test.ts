// FORMAT-DERIVED: ECMA-376 Part 1 17.16.5.7 (legacy form-field check box: w:checkBox with w:default and w:checked inside w:ffData), 17.3.3.30 (w:sym, a symbol font and a code point), and the relationship types .../relationships/chart and .../diagramData (Part 1 15.2.x, 20.1.2.2.x); the Wingdings code points 0xFC, 0xFB, 0xFE, 0xFD and 0xA8 are the tick, cross and box glyphs of the font. The d3.docx cell shape (w:sym F0FB and F0FC in table cells) is HAND-DERIVED from the capture in the report that named it.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { docxTables, docxText, formatDocxTables } from '../src/docx_extract.js'
import { pptxAllSlidesText, pptxSlideText } from '../src/pptx_extract.js'
import { buildPptxFixture } from './helpers/ooxml_fixtures.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-leftout-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

function writeDocx(name: string, body: string, extra: Record<string, string> = {}): string {
  const files: Record<string, Uint8Array> = { 'word/document.xml': strToU8(`<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`) }
  for (const [part, xml] of Object.entries(extra)) files[part] = strToU8(xml)
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

const para = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const cell = (inner: string): string => `<w:tc><w:p>${inner}</w:p></w:tc>`
const sym = (hex: string): string => `<w:r><w:sym w:font="Wingdings" w:char="${hex}"/></w:r>`
const box = (inner: string): string => `<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="c"/><w:enabled/><w:checkBox><w:sizeAuto/>${inner}</w:checkBox></w:ffData></w:fldChar></w:r>`
const part = (text: string): string => `<?xml version="1.0"?><w:hdr ${W}><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:hdr>`

describe('check boxes and Wingdings marks print as text', () => {
  const table = `<w:tbl><w:tr>${cell('<w:r><w:t>Audit log</w:t></w:r>')}${cell(sym('F0FB'))}${cell(sym('F0FC'))}</w:tr></w:tbl>`

  it('prints a cross and a tick in docx-text', async () => {
    const text = await docxText(writeDocx('marks.docx', table))
    expect(text).toContain('\u2717')
    expect(text).toContain('\u2713')
  })

  it('prints a cross and a tick in docx-tables', async () => {
    const tables = await docxTables(writeDocx('marks-tables.docx', table))
    expect(tables[0]?.rows[0]).toEqual(['Audit log', '\u2717', '\u2713'])
    expect(formatDocxTables(tables)).toContain('| Audit log | \u2717 | \u2713 |')
  })

  it('prints ticked and empty boxes, and leaves an unlisted symbol alone', async () => {
    const body = `<w:p>${box('<w:default w:val="1"/>')}<w:r><w:t> on</w:t></w:r></w:p><w:p>${box('<w:default w:val="0"/>')}<w:r><w:t> off</w:t></w:r></w:p><w:p>${box('<w:default w:val="0"/><w:checked/>')}<w:r><w:t> set</w:t></w:r></w:p><w:p>${box('<w:default w:val="1"/><w:checked w:val="0"/>')}<w:r><w:t> cleared</w:t></w:r></w:p><w:p>${sym('F0FE')}${sym('F0A8')}${sym('F041')}</w:p>`
    const text = await docxText(writeDocx('boxes.docx', body))
    expect(text).toBe('\u2611 on\n\n\u2610 off\n\n\u2611 set\n\n\u2610 cleared\n\n\u2611\u2610')
  })
})

describe('docx-text names what it leaves out', () => {
  it('names charts, SmartArt and the parts that carry text, only when the option is on', async () => {
    const file = writeDocx('rich.docx', para('Body'), {
      'word/charts/chart1.xml': '<c:chartSpace/>',
      'word/charts/chart2.xml': '<c:chartSpace/>',
      'word/diagrams/data1.xml': '<dgm:dataModel/>',
      'word/header1.xml': part('Page header'),
      'word/footer1.xml': part(''),
      'word/footnotes.xml': part('A note'),
      'word/comments.xml': part('Check this'),
    })
    expect(await docxText(file, { noteLeftOut: true })).toBe('Body\n\n[Left out of this text: 2 charts, SmartArt, headers, footnotes, comments]')
    // The embedding extractor calls with no option: the closing line stays out of the search index.
    expect(await docxText(file)).toBe('Body')
  })

  it('adds no line to a document that has nothing left out', async () => {
    const file = writeDocx('plain.docx', para('Body'), { 'word/header1.xml': part(' '), 'word/footnotes.xml': part('') })
    expect(await docxText(file, { noteLeftOut: true })).toBe('Body')
  })
})

describe('pptx-slide names what it leaves out', () => {
  function deck(name: string, rels: string): string {
    const files = unzipSync(buildPptxFixture([{ title: 'Only' }]))
    const relsPath = 'ppt/slides/_rels/slide1.xml.rels'
    const base = files[relsPath] !== undefined ? strFromU8(files[relsPath]) : '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
    files[relsPath] = strToU8(base.replace('</Relationships>', `${rels}</Relationships>`))
    const file = path.join(dir, name)
    fs.writeFileSync(file, Buffer.from(zipSync(files)))
    return file
  }
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

  it('closes with a line naming the chart and the SmartArt, and the search index text has none', async () => {
    const file = deck('rich.pptx', `<Relationship Id="rId90" Type="${REL}/chart" Target="../charts/chart1.xml"/><Relationship Id="rId91" Type="${REL}/diagramData" Target="../diagrams/data1.xml"/>`)
    const text = await pptxSlideText(file, 1, false)
    expect(text.endsWith('[Left out of this slide: 1 chart, SmartArt]')).toBe(true)
    expect(await pptxAllSlidesText(file, false)).not.toContain('Left out')
  })

  it('adds no line to a slide with no chart or SmartArt', async () => {
    const file = deck('plain.pptx', '')
    expect(await pptxSlideText(file, 1, false)).not.toContain('Left out')
  })
})
