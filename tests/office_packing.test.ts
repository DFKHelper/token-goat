/** Office files packed the way producers other than Word and Excel pack them: part names in another case or with backslashes, a main document part under another name, an archive stored inside the document, and a file that is not a zip at all. FORMAT-DERIVED from ECMA-376 Part 2 (OPC): 6.2.2.3 says part names are compared case-insensitively, 9.1.1 says a package may name its main part through the officeDocument relationship in `_rels/.rels`; backslash names are what Apache POI bug 49609 (https://bz.apache.org/bugzilla/show_bug.cgi?id=49609) reported from a real producer. */
import { strToU8, unzipSync, zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { docxText } from '../src/docx_extract.js'
import { readOoxmlZip } from '../src/ooxml_extract.js'
import { readXlsxWorkbook } from '../src/xlsx_reader.js'
import { buildDocxFixture } from './helpers/ooxml_fixtures.js'
import { buildStreamedZip } from './helpers/zip_bomb_fixture.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-packing-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const SHEET = `<?xml version="1.0" encoding="UTF-8"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`
const SHARED = `<?xml version="1.0" encoding="UTF-8"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>packed text</t></si></sst>`
const WORKBOOK = `<?xml version="1.0" encoding="UTF-8"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`
const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`

function writeXlsx(name: string, rename: (part: string) => string): string {
  const parts: Record<string, string> = {
    'xl/workbook.xml': WORKBOOK,
    'xl/_rels/workbook.xml.rels': WORKBOOK_RELS,
    'xl/worksheets/sheet1.xml': SHEET,
    'xl/sharedStrings.xml': SHARED,
  }
  const files: Record<string, Uint8Array> = {}
  for (const [part, xml] of Object.entries(parts)) files[rename(part)] = strToU8(xml)
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

describe('xlsx part names', () => {
  it('reads the shared strings of a workbook that names the part xl/SharedStrings.xml', async () => {
    const file = writeXlsx('caps.xlsx', (p) => p.replace('sharedStrings', 'SharedStrings'))
    const ws = (await readXlsxWorkbook(file)).getWorksheet('S')
    expect(ws?.getCell('A1').text).toBe('packed text')
  })

  it('reads a workbook whose part names use backslashes and lower case', async () => {
    const file = writeXlsx('backslash.xlsx', (p) => p.toLowerCase().replaceAll('/', String.fromCharCode(92)))
    const ws = (await readXlsxWorkbook(file)).getWorksheet('S')
    expect(ws?.getCell('A1').text).toBe('packed text')
  })
})

function writeDocx(name: string, mutate: (files: Record<string, Uint8Array>) => void): string {
  const files = unzipSync(buildDocxFixture([{ text: 'main part text' }]))
  mutate(files)
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

const ROOT_RELS = (target: string): Uint8Array =>
  strToU8(
    `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
  )

describe('docx main part', () => {
  it('finds the main part the package relationships name', async () => {
    const file = writeDocx('doc2.docx', (files) => {
      files['word/document2.xml'] = files['word/document.xml']!
      delete files['word/document.xml']
      files['_rels/.rels'] = ROOT_RELS('word/document2.xml')
    })
    expect(await docxText(file)).toContain('main part text')
  })

  it('finds a main part named with a leading slash', async () => {
    const file = writeDocx('doc3.docx', (files) => {
      files['word/main.xml'] = files['word/document.xml']!
      delete files['word/document.xml']
      files['_rels/.rels'] = ROOT_RELS('/word/main.xml')
    })
    expect(await docxText(file)).toContain('main part text')
  })

  it('falls back to word/document.xml when the relationships name nothing usable', async () => {
    const file = writeDocx('doc4.docx', (files) => {
      files['_rels/.rels'] = ROOT_RELS('word/missing.xml')
    })
    expect(await docxText(file)).toContain('main part text')
  })

  it('reads a document that holds another document inside it', async () => {
    const file = path.join(dir, 'nested.docx')
    const body = strToU8('<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>outer text</w:t></w:r></w:p></w:body></w:document>')
    const outer = buildStreamedZip([
      { name: 'word/document.xml', data: body },
      { name: 'word/embeddings/Attached.docx', data: buildDocxFixture([{ text: 'inner text' }]) },
    ])
    fs.writeFileSync(file, Buffer.from(outer))
    expect(await docxText(file)).toContain('outer text')
  })
})

describe('a file that is not a zip', () => {
  it('says a file starting with the compound-file signature is password-protected or an old binary format', async () => {
    const file = path.join(dir, 'pass.docx')
    // The first bytes of an OLE2 compound file, which Office writes for an encrypted package and for the binary formats (MS-CFB 2.2, https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-cfb/53989ce4-7b05-4f8d-829b-d08d6148375b).
    fs.writeFileSync(file, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]))
    await expect(readOoxmlZip(file, '.docx')).rejects.toThrow(/not a valid \.docx file: .*password-protected or old binary Office file/)
  })

  it('keeps the plain message for a file with other bytes', async () => {
    const file = path.join(dir, 'plain.docx')
    fs.writeFileSync(file, 'just text')
    const err = await readOoxmlZip(file, '.docx').catch((e: Error) => e)
    expect((err as Error).message).toMatch(/not a valid \.docx file/)
    expect((err as Error).message).not.toMatch(/password/)
  })
})
