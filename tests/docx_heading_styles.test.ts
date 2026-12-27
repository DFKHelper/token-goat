import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { docxOutline, docxText } from '../src/docx_extract.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-docx-styles-'))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

// Provenance: FORMAT-DERIVED from ECMA-376 part 1 section 17.7 (styles): a `w:style` carries `w:styleId` (the id a paragraph's `w:pStyle` names), `w:name` (a built-in style keeps its canonical name such as "heading 1" whatever the UI language), `w:basedOn` (17.7.4.3) and in `w:pPr` an `w:outlineLvl` (17.3.1.20, 0-based). The ids `Titre1` and `Ueberschrift2` are made up for the test, the structure is the standard's.
const STYLES = `<?xml version="1.0"?><w:styles>
<w:style w:type="paragraph" w:styleId="Titre1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Kapitel"><w:name w:val="Kapitel"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="SousKapitel"><w:name w:val="Sous"/><w:basedOn w:val="Kapitel"/></w:style>
<w:style w:type="paragraph" w:styleId="Corps"><w:name w:val="Body Text"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="Normal"/></w:style>
</w:styles>`

function para(style: string, text: string): string {
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
}

function writeDocx(name: string, body: string, styles: string | null): string {
  const p = path.join(dir, name)
  const parts: Record<string, Uint8Array> = {
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`),
  }
  if (styles !== null) parts['word/styles.xml'] = strToU8(styles)
  fs.writeFileSync(p, zipSync(parts))
  return p
}

describe('docx headings through the document styles part', () => {
  const body = para('Titre1', 'Premier') + para('Kapitel', 'Zweiter') + para('SousKapitel', 'Dritter') + para('Corps', 'texte') + para('Heading3', 'pas un titre')

  it('resolves a localized id by its built-in name and by outline level, following basedOn', async () => {
    const file = writeDocx('localized.docx', body, STYLES)
    expect(await docxOutline(file)).toEqual([
      { level: 1, text: 'Premier' },
      { level: 2, text: 'Zweiter' },
      { level: 2, text: 'Dritter' },
    ])
  })

  it('marks the same paragraphs in the markdown text', async () => {
    const file = writeDocx('localized-md.docx', body, STYLES)
    const text = await docxText(file, { markdownHeadings: true })
    expect(text).toContain('# Premier')
    expect(text).toContain('## Zweiter')
    expect(text).toContain('## Dritter')
    expect(text).not.toContain('# texte')
    expect(text).not.toContain('# pas un titre')
  })

  it('still reads the English ids when there is no styles part', async () => {
    const file = writeDocx('no-styles.docx', para('Heading2', 'Alpha') + para('Title', 'Top'), null)
    expect(await docxOutline(file)).toEqual([{ level: 2, text: 'Alpha' }, { level: 1, text: 'Top' }])
  })

  it('falls back to the id for a style the styles part does not define', async () => {
    const file = writeDocx('undefined-style.docx', para('Heading1', 'Alpha'), STYLES)
    expect(await docxOutline(file)).toEqual([{ level: 1, text: 'Alpha' }])
  })

  it('does not let a basedOn cycle hang the read', async () => {
    const cyc = '<w:styles><w:style w:type="paragraph" w:styleId="A"><w:name w:val="A"/><w:basedOn w:val="B"/></w:style><w:style w:type="paragraph" w:styleId="B"><w:name w:val="B"/><w:basedOn w:val="A"/></w:style></w:styles>'
    const file = writeDocx('cycle.docx', para('A', 'x'), cyc)
    expect(await docxOutline(file)).toEqual([])
  })
})
