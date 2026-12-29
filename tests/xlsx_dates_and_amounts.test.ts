// FORMAT-DERIVED: built-in number format ids 27-36 and 50-58 are the date and time formats of the numFmt table in ECMA-376 Part 1 18.8.30 (ids 27-31, 36, 50-54 date forms, 32-35 and 55-58 time forms), the same ids SheetJS lists in its SSF table (https://git.sheetjs.com/sheetjs/sheetjs/src/branch/master/packages/ssf/src/table.ts). HAND-DERIVED: the padding code `#,##0.00_R_S_D_-` is the currency form from the x1.xlsx report (CAPTURE of a real workbook that printed 1234.5 as 1903-05-18T12:00:00.000Z); serial 45292 is 2024-01-01 and a serial below 1 is a time of day.
import { zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { headSheet } from '../src/xlsx_extract.js'
import { formatCodeIsDate, readXlsxWorkbook } from '../src/xlsx_reader.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xlsxdates-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

/** A one-sheet workbook whose second row holds `value` under a style with the given numFmtId (and custom code when given). */
function buildOne(opts: { numFmtId: number; formatCode?: string; value: string; date1904?: boolean }): string {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
  const numFmts = opts.formatCode === undefined ? '' : `<numFmts count="1"><numFmt numFmtId="${opts.numFmtId}" formatCode="${opts.formatCode}"/></numFmts>`
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    'xl/workbook.xml': enc(`<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${opts.date1904 === true ? '<workbookPr date1904="1"/>' : ''}<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/styles.xml': enc(`<styleSheet xmlns="${MAIN}">${numFmts}<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="${opts.numFmtId}"/></cellXfs></styleSheet>`),
    'xl/worksheets/sheet1.xml': enc(`<worksheet xmlns="${MAIN}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row><row r="2"><c r="A2" s="1"><v>${opts.value}</v></c></row></sheetData></worksheet>`),
  }
  const file = path.join(dir, `wb-${Math.random().toString(36).slice(2)}.xlsx`)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

async function printed(opts: Parameters<typeof buildOne>[0]): Promise<string> {
  const text = await headSheet(buildOne(opts), 'S', 5)
  return text.split('\n')[1] ?? ''
}

describe('formatCodeIsDate tells padding and text from date letters', () => {
  it.each(['#,##0.00_R_S_D_-', '_(* #,##0.00_);_(* \\(#,##0.00\\)', '0.00*d', '"Total days" #,##0', '#,##0\\ \\d\\a\\y\\s'])('%s is a number format', (code) => {
    expect(formatCodeIsDate(code)).toBe(false)
  })

  it.each(['yyyy-mm-dd', 'h:mm:ss', '[$-409]h:mm AM/PM', 'yyyy"y" mm"m"', 'dd_)\\ mmm'])('%s is a date format', (code) => {
    expect(formatCodeIsDate(code)).toBe(true)
  })
})

describe('built-in date and time ids', () => {
  const ids = [...Array.from({ length: 10 }, (_, i) => 27 + i), ...Array.from({ length: 9 }, (_, i) => 50 + i)]
  it.each(ids)('numFmtId %i reads as a date', async (numFmtId) => {
    const ws = (await readXlsxWorkbook(buildOne({ numFmtId, value: '45292' }))).getWorksheet('S')
    expect(ws?.getCell('A2').value).toBeInstanceOf(Date)
  })

  it('leaves a number format that is not a date alone', async () => {
    const ws = (await readXlsxWorkbook(buildOne({ numFmtId: 37, value: '45292' }))).getWorksheet('S')
    expect(ws?.getCell('A2').value).toBe(45292)
  })
})

describe('what a cell prints', () => {
  it('prints an amount with currency padding as the number', async () => {
    expect(await printed({ numFmtId: 170, formatCode: '#,##0.00_R_S_D_-', value: '1234.5' })).toBe('1234.5')
  })

  it('prints built-in formats 31 and 57 as dates, not as 45292', async () => {
    expect(await printed({ numFmtId: 31, value: '45292' })).toBe('2024-01-01')
    expect(await printed({ numFmtId: 57, value: '45292' })).toBe('2024-01-01')
  })

  it('prints a cell that holds only a time as a time', async () => {
    expect(await printed({ numFmtId: 18, value: '0.5' })).toBe('12:00:00')
    expect(await printed({ numFmtId: 21, value: '0.75' })).toBe('18:00:00')
  })

  it('prints a time in a 1904 workbook as a time', async () => {
    expect(await printed({ numFmtId: 18, value: '0.25', date1904: true })).toBe('06:00:00')
  })

  it('prints the digits of a whole number past 2^53 under a date format', async () => {
    // HAND-DERIVED: 9007199254740993 is 2^53 + 1, which Number() rounds to 9007199254740992, and as a serial it is far past any date.
    expect(await printed({ numFmtId: 14, value: '9007199254740993' })).toBe('9007199254740993')
    expect(await printed({ numFmtId: 14, value: '12345678901234567890' })).toBe('12345678901234567890')
  })

  it('still prints a date with a time of day in full', async () => {
    expect(await printed({ numFmtId: 22, value: '45292.5' })).toBe('2024-01-01T12:00:00.000Z')
  })
})
