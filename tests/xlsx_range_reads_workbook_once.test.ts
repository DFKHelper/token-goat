/** `xlsx-range` reads the workbook once, also when the range does not start at row 1 and the column names come from the sheet's first row, and still masks a value by the name its column has there. Provenance: HAND-DERIVED. The workbook is written out in full below from the OOXML spreadsheet layout (ECMA-376 Part 1, 18.3.1.96 for a cell and 18.3.1.73 for a row); the read count is the number of calls to readXlsxWorkbook. */

import { zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as XlsxReader from '../src/xlsx_reader.js'

const reads = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/xlsx_reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof XlsxReader>()
  return {
    ...actual,
    readXlsxWorkbook: (...args: Parameters<typeof actual.readXlsxWorkbook>) => {
      reads.count++
      return actual.readXlsxWorkbook(...args)
    },
  }
})

import { cmdXlsxRange } from '../src/cli_office.js'

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const SECRET = 'Zq7vK2mX9pLw4RtB8nYc'

let dir: string
let file: string

function inline(ref: string, text: string): string {
  return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

beforeEach(() => {
  reads.count = 0
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xlsx-range-once-'))
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
  const rows = [
    `<row r="1">${inline('A1', 'name')}${inline('B1', 'password')}</row>`,
    `<row r="2">${inline('A2', 'alice')}${inline('B2', SECRET)}</row>`,
  ].join('')
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    'xl/workbook.xml': enc(`<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': enc(`<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`),
  }
  file = path.join(dir, 'book.xlsx')
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function printed(range: string): Promise<string> {
  let text = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => {
    text += s
    return true
  }) as typeof process.stdout.write)
  await cmdXlsxRange(file, { range })
  vi.restoreAllMocks()
  return text
}

describe('xlsx-range', () => {
  it('reads the workbook once for a range below the header row', async () => {
    const text = await printed('A2:B2')
    expect(text).toContain('alice')
    expect(reads.count).toBe(1)
  })

  it('still masks a value by the name its column has in the first row', async () => {
    const text = await printed('A2:B2')
    expect(text).not.toContain(SECRET)
  })

  it('reads the workbook once for a range that starts at the header row', async () => {
    const text = await printed('A1:B2')
    expect(text).toContain('password')
    expect(text).not.toContain(SECRET)
    expect(reads.count).toBe(1)
  })
})
