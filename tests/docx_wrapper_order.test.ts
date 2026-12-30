import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { docxOutline, docxTables, docxText } from '../src/docx_extract.js'
import { pptxSlideText } from '../src/pptx_extract.js'
import { rewriteTags } from '../src/ooxml_extract.js'

// Provenance: FORMAT-DERIVED from ECMA-376 Part 1: w:hyperlink 17.16.22, w:ins 17.13.5.18, w:moveFrom 17.13.5.22, w:sdt/w:sdtContent 17.5.2.29/17.5.2.34, w:tbl/w:tr/w:tc 17.4, a:fld 21.1.2.2.4. The bytes are re-typed from those grammars, not copied from a saved document. The runs on both sides of each wrapper are the load-bearing part: the parser folds same-name siblings into one array at the first one's position, so a run left inside a wrapper is read after every run beside it.
let dir: string

function r(text: string): string {
  return `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
}

function write(name: string, body: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, zipSync({ 'word/document.xml': strToU8(`<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`) }))
  return file
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-docx-wrap-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('Word wrappers do not reorder a paragraph', () => {
  it('keeps a sentence with two links in the middle in reading order', async () => {
    const body = `<w:p>${r('See ')}<w:hyperlink r:id="rId1">${r('the spec')}</w:hyperlink>${r(' and ')}<w:hyperlink r:id="rId2">${r('the guide')}</w:hyperlink>${r(' for details.')}</w:p>`
    expect(await docxText(write('links.docx', body))).toBe('See the spec and the guide for details.')
  })

  it('keeps a tracked insertion where it sits and hides a tracked deletion', async () => {
    const body = `<w:p>${r('one ')}<w:ins w:id="1" w:author="a">${r('two ')}</w:ins>${r('three ')}<w:del w:id="2" w:author="a"><w:r><w:delText>gone </w:delText></w:r></w:del>${r('four')}</w:p>`
    expect(await docxText(write('ins.docx', body))).toBe('one two three four')
  })

  it('shows moved text once, at its new place', async () => {
    const body = `<w:p>${r('A ')}<w:moveFrom w:id="3" w:author="a">${r('moved ')}</w:moveFrom>${r('B ')}<w:moveTo w:id="4" w:author="a">${r('moved ')}</w:moveTo>${r('C')}</w:p>`
    expect(await docxText(write('move.docx', body))).toBe('A B moved C')
  })

  it('keeps text inside a content control and a smart tag in order', async () => {
    const body = `<w:p>${r('x ')}<w:sdt><w:sdtPr><w:alias w:val="a"/></w:sdtPr><w:sdtContent>${r('y ')}</w:sdtContent></w:sdt>${r('z ')}<w:smartTag w:uri="u" w:element="e">${r('w ')}</w:smartTag>${r('v')}</w:p>`
    expect(await docxText(write('sdt.docx', body))).toBe('x y z w v')
  })

  it('does not take a tag whose name only starts like a wrapper', async () => {
    const body = `<w:p><w:pPr><w:rPr><w:ins w:id="9" w:author="a"/></w:rPr></w:pPr>${r('kept ')}<w:insFoo>${r('also')}</w:insFoo></w:p>`
    expect(await docxText(write('prefix.docx', body))).toContain('kept')
  })

  it('reads past an attribute value that holds a greater-than sign', async () => {
    const body = `<w:p>${r('a ')}<w:hyperlink w:tooltip="x > y">${r('b ')}</w:hyperlink>${r('c')}</w:p>`
    expect(await docxText(write('gt.docx', body))).toBe('a b c')
  })
})

describe('Word tables keep their place between paragraphs', () => {
  const table = (cells: string[]): string => `<w:tbl><w:tblPr/><w:tr>${cells.map((c) => `<w:tc><w:tcPr/><w:p>${r(c)}</w:p></w:tc>`).join('')}</w:tr></w:tbl>`
  const heading = (text: string, n: number): string => `<w:p><w:pPr><w:pStyle w:val="Heading${n}"/></w:pPr>${r(text)}</w:p>`

  it('prints a table between two headings between them, and lists both headings', async () => {
    const file = write('tbl.docx', `${heading('First', 1)}<w:p>${r('intro')}</w:p>${table(['c1', 'c2'])}${heading('Second', 1)}<w:p>${r('outro')}</w:p>`)
    expect(await docxText(file, { markdownHeadings: true })).toBe('# First\n\nintro\n\nc1\n\nc2\n\n# Second\n\noutro')
    expect(await docxOutline(file)).toEqual([{ level: 1, text: 'First' }, { level: 1, text: 'Second' }])
  })

  it('prints a table inside a table cell in order', async () => {
    const inner = `<w:tbl><w:tr><w:tc><w:p>${r('inner')}</w:p></w:tc></w:tr></w:tbl>`
    const file = write('nested.docx', `<w:p>${r('before')}</w:p><w:tbl><w:tr><w:tc><w:p>${r('outer1')}</w:p>${inner}<w:p>${r('outer2')}</w:p></w:tc></w:tr></w:tbl><w:p>${r('after')}</w:p>`)
    expect(await docxText(file)).toBe('before\n\nouter1\n\ninner\n\nouter2\n\nafter')
  })

  it('still reports the tables as tables', async () => {
    const file = write('tables.docx', `<w:p>${r('before')}</w:p>${table(['a', 'b'])}<w:p>${r('after')}</w:p>`)
    const tables = await docxTables(file)
    expect(tables).toHaveLength(1)
    expect(tables[0]?.rows).toEqual([['a', 'b']])
  })
})

describe('PowerPoint fields keep their place between runs', () => {
  it('prints a field between the two runs around it', async () => {
    const slide = '<?xml version="1.0"?><p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Page </a:t></a:r><a:fld id="{1}" type="slidenum"><a:rPr/><a:t>7</a:t></a:fld><a:r><a:t> of ten</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
    const file = path.join(dir, 'fld.pptx')
    fs.writeFileSync(file, zipSync({ 'ppt/slides/slide1.xml': strToU8(slide) }))
    const text = await pptxSlideText(file, 1, false)
    expect(text).toContain('Page 7 of ten')
  })
})

describe('rewriteTags is linear on hostile input', () => {
  it('handles a long run of unclosed tags with unclosed quotes in bounded steps', () => {
    const hostile = '<w:ins w:a="'.repeat(40000)
    expect(rewriteTags(hostile, { drop: new Set(['w:ins']) })).toBe(hostile)
  })

  it('copies a string it does not rewrite unchanged', () => {
    expect(rewriteTags('<w:p><w:r>a</w:r></w:p>', { drop: new Set(['w:hyperlink']) })).toBe('<w:p><w:r>a</w:r></w:p>')
  })
})
