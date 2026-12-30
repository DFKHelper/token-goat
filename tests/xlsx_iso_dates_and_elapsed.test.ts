/** Cells of type `d` (ISO 8601 text) and elapsed-time formats (`[h]:mm`, `[m]`, `[s]`), read from hand-authored SpreadsheetML parts. Provenance: FORMAT-DERIVED from ECMA-376 Part 1 (4th ed.) 18.18.11 ST_CellType (`d` is a date in ISO 8601 form), 18.8.30 numFmt (builtin id 46 is `[h]:mm:ss`) and 18.8.31 number-format codes (a bracketed `[h]`, `[m]` or `[s]` is elapsed time and may pass 24, 60); the expected strings are HAND-DERIVED from the serial arithmetic (30 hours is 1.25 days) and no run of Excel or LibreOffice produced these sheets, so they prove agreement with the specification and not with a shipped writer. */
import { zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { headSheet } from '../src/xlsx_extract.js'
import { formatCodeIsDate, readXlsxWorkbook } from '../src/xlsx_reader.js'

let dir: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xlsxiso-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

function buildOne(opts: { cell: string; numFmtId?: number; formatCode?: string; shared?: string[]; date1904?: boolean }): string {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
  const id = opts.numFmtId ?? 0
  const numFmts = opts.formatCode === undefined ? '' : `<numFmts count="1"><numFmt numFmtId="${id}" formatCode="${opts.formatCode}"/></numFmts>`
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    'xl/workbook.xml': enc(`<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${opts.date1904 === true ? '<workbookPr date1904="1"/>' : ''}<sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/styles.xml': enc(`<styleSheet xmlns="${MAIN}">${numFmts}<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="${id}"/></cellXfs></styleSheet>`),
    'xl/worksheets/sheet1.xml': enc(`<worksheet xmlns="${MAIN}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row><row r="2">${opts.cell}</row></sheetData></worksheet>`),
  }
  if (opts.shared !== undefined) files['xl/sharedStrings.xml'] = enc(`<sst xmlns="${MAIN}">${opts.shared.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`)
  const file = path.join(dir, `wb-${Math.random().toString(36).slice(2)}.xlsx`)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

async function printed(opts: Parameters<typeof buildOne>[0]): Promise<string> {
  const text = await headSheet(buildOne(opts), 'S', 5)
  return text.split('\n')[1] ?? ''
}

function num(v: number | string, opts: Omit<Parameters<typeof buildOne>[0], 'cell'>): Parameters<typeof buildOne>[0] {
  return { ...opts, cell: `<c r="A2" s="1"><v>${v}</v></c>` }
}

describe('a cell of type d keeps its ISO 8601 text', () => {
  it.each(['2024-01-01', '2024-03-05T14:30:00Z', '2024-03-05T14:30:00.250'])('prints %s', async (iso) => {
    expect(await printed({ cell: `<c r="A2" t="d"><v>${iso}</v></c>` })).toBe(iso)
  })

  it('reads the value as text, not as an empty cell', async () => {
    const ws = (await readXlsxWorkbook(buildOne({ cell: '<c r="A2" t="d"><v>2024-01-01</v></c>' }))).getWorksheet('S')
    expect(ws?.getCell('A2').value).toBe('2024-01-01')
  })

  it('still reads a cell with no value as empty', async () => {
    expect(await printed({ cell: '<c r="A2" t="d"><v></v></c>' })).toBe('')
  })
})

describe('an elapsed-time format prints past 24 hours', () => {
  const H = { numFmtId: 170, formatCode: '[h]:mm:ss' }

  it.each([
    ['1.25', '30:00:00'],
    ['0.5', '12:00:00'],
    ['4.5', '108:00:00'],
    ['1.0208333333333333', '24:30:00'],
    ['0', '0:00:00'],
    ['-1.25', '-30:00:00'],
    ['1.0000115740740741', '24:00:01'],
  ])('[h]:mm:ss of %s is %s', async (v, want) => {
    expect(await printed(num(v, H))).toBe(want)
  })

  it('reads builtin id 46 as [h]:mm:ss', async () => {
    expect(await printed(num('1.25', { numFmtId: 46 }))).toBe('30:00:00')
  })

  it('prints [h]:mm without seconds and [hh] with a padded hour', async () => {
    expect(await printed(num('1.25', { numFmtId: 171, formatCode: '[h]:mm' }))).toBe('30:00')
    expect(await printed(num('0.125', { numFmtId: 171, formatCode: '[hh]:mm' }))).toBe('03:00')
  })

  // HAND-DERIVED from the serial arithmetic (24 hours and 1 second is 1.0000115740740741 days); the rule that `[h]:ss` shows the seconds field after the hours is the task's statement of Excel's behaviour, not a captured Excel run.
  it('prints the seconds after the hours under [h]:ss', async () => {
    expect(await printed(num('1.0000115740740741', { numFmtId: 180, formatCode: '[h]:ss' }))).toBe('24:01')
    expect(await printed(num('1.0208333333333333', { numFmtId: 180, formatCode: '[h]:ss' }))).toBe('24:00')
  })

  it('prints [m] and [s] as total minutes and seconds', async () => {
    expect(await printed(num('1.25', { numFmtId: 172, formatCode: '[m]' }))).toBe('1800')
    expect(await printed(num('0.0425', { numFmtId: 173, formatCode: '[m]:ss' }))).toBe('61:12')
    expect(await printed(num('1.25', { numFmtId: 174, formatCode: '[s]' }))).toBe('108000')
  })

  it('rounds a fractional number of seconds to the nearest second', async () => {
    expect(await printed(num('0.000011574074074074073', H))).toBe('0:00:01')
  })

  it('prints the same hours in a 1904 workbook', async () => {
    expect(await printed(num('1.25', { ...H, date1904: true }))).toBe('30:00:00')
  })

  it('keeps the number under the elapsed text, not a Date', async () => {
    const ws = (await readXlsxWorkbook(buildOne(num('1.25', H)))).getWorksheet('S')
    expect(ws?.getCell('A2').value).toBe(1.25)
  })

  it('reads a bracket inside a quoted literal as a plain number', async () => {
    expect(await printed(num('1.25', { numFmtId: 175, formatCode: '0.00&quot;[h]&quot;' }))).toBe('1.25')
  })
})

describe('a normal date or time format stays as it was', () => {
  it('prints a time of day under h:mm:ss', async () => {
    expect(await printed(num('0.5', { numFmtId: 176, formatCode: 'h:mm:ss' }))).toBe('12:00:00')
  })

  it('prints a date and time under yyyy-mm-dd h:mm', async () => {
    expect(await printed(num('45292.5', { numFmtId: 177, formatCode: 'yyyy-mm-dd h:mm' }))).toBe('2024-01-01T12:00:00.000Z')
  })

  it('prints a date in a 1904 workbook as before', async () => {
    expect(await printed(num('0', { numFmtId: 14, date1904: true }))).toBe('1904-01-01')
  })

  it('reads a quoted letter h or m as text, not a date or elapsed code', async () => {
    expect(formatCodeIsDate('0.0"h"')).toBe(false)
    expect(formatCodeIsDate('0"m"')).toBe(false)
    expect(formatCodeIsDate('yyyy"h"mm')).toBe(true)
    expect(await printed(num('1.25', { numFmtId: 178, formatCode: '0.00&quot;h&quot;' }))).toBe('1.25')
    expect(await printed(num('45292', { numFmtId: 179, formatCode: 'yyyy&quot;h&quot;mm' }))).toBe('2024-01-01')
  })

  it('treats a bare elapsed code as a date or time format', () => {
    expect(formatCodeIsDate('[h]')).toBe(true)
    expect(formatCodeIsDate('[h]:mm:ss')).toBe(true)
    expect(formatCodeIsDate('[Red]0.00')).toBe(false)
  })
})

describe('a shared string under a date or elapsed style stays text', () => {
  it('prints the string, not a date', async () => {
    const cell = '<c r="A2" s="1" t="s"><v>0</v></c>'
    expect(await printed({ cell, numFmtId: 14, shared: ['2024-01-01 (est.)'] })).toBe('2024-01-01 (est.)')
    expect(await printed({ cell, numFmtId: 46, shared: ['thirty hours'] })).toBe('thirty hours')
  })
})
