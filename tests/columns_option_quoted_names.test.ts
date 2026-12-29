// PROVENANCE: HAND-DERIVED. Every file below is written out in full and each expected answer is a value typed into it; the --columns grammar is one CSV line (RFC 4180 quoting), the same grammar the file itself is read with.
import { zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { cmdXlsxQuery } from '../src/cli_office.js'
import { parseColumnList, queryCsv } from '../src/csv_query.js'
import { runCsvQuery } from '../src/read_structured_data.js'

let dir: string
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cols-'))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})
afterEach(() => vi.restoreAllMocks())

function capture(run: () => number | Promise<unknown>): Promise<{ code: unknown; out: string; err: string }> {
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true }) as typeof process.stderr.write)
  return Promise.resolve(run()).then((code) => {
    vi.restoreAllMocks()
    return { code, out, err }
  })
}

const CSV = '"last, first",age,city\n"Doe, Jane",30,Oslo\n"Roe, Rick",41,Rome\n'

describe('parseColumnList', () => {
  it('keeps an unquoted list as it was: split at commas, each name trimmed, blanks dropped', () => {
    expect(parseColumnList('a, b ,,c')).toEqual(['a', 'b', 'c'])
  })
  it('reads a quoted name holding a comma as one name, alone and beside a plain one', () => {
    expect(parseColumnList('"last, first"')).toEqual(['last, first'])
    expect(parseColumnList('age,"last, first"')).toEqual(['age', 'last, first'])
    expect(parseColumnList('"say ""hi""",age')).toEqual(['say "hi"', 'age'])
  })
})

describe('csv-query --columns', () => {
  it('selects a column whose name holds a comma, alone and beside a plain name', async () => {
    const file = path.join(dir, 'people.csv')
    fs.writeFileSync(file, CSV, 'utf-8')
    const alone = await capture(() => runCsvQuery({ file, columns: '"last, first"', json: true }))
    expect(alone.code).toBe(0)
    expect(alone.out).toContain('Doe, Jane')
    expect(alone.out).not.toContain('Oslo')
    const beside = await capture(() => runCsvQuery({ file, columns: 'city,"last, first"', json: true }))
    expect(beside.code).toBe(0)
    expect(beside.out).toContain('Oslo')
    expect(beside.out).toContain('Roe, Rick')
    expect(beside.out).not.toContain('41')
  })

  it('keeps an unquoted list meaning what it meant', async () => {
    const file = path.join(dir, 'plain.csv')
    fs.writeFileSync(file, 'a,b,c\n1,2,3\n', 'utf-8')
    const r = await capture(() => runCsvQuery({ file, columns: 'a, c', json: true }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('3')
    expect(r.out).not.toContain('2')
  })

  it('quotes such a name in the available list so the list can be copied back', () => {
    let message = ''
    try {
      queryCsv(CSV, { columns: ['nope'] })
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('(available: "last, first", age, city)')
    const available = /\(available: (.*)\)/.exec(message)![1] as string
    expect(parseColumnList(available)).toEqual(['last, first', 'age', 'city'])
  })
})

describe('xlsx-query --columns', () => {
  it('selects a header holding a comma', async () => {
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
    const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    const cell = (r: string, t: string): string => `<c r="${r}" t="inlineStr"><is><t>${t}</t></is></c>`
    const files: Record<string, Uint8Array> = {
      '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
      'xl/workbook.xml': enc(`<workbook xmlns="${main}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
      'xl/styles.xml': enc(`<styleSheet xmlns="${main}"><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`),
      'xl/worksheets/sheet1.xml': enc(`<worksheet xmlns="${main}"><sheetData><row r="1">${cell('A1', 'last, first')}${cell('B1', 'age')}</row><row r="2">${cell('A2', 'Doe, Jane')}${cell('B2', '30')}</row></sheetData></worksheet>`),
    }
    const file = path.join(dir, 'people.xlsx')
    fs.writeFileSync(file, Buffer.from(zipSync(files)))
    const r = await capture(() => cmdXlsxQuery(file, { sheet: 'S', columns: '"last, first"', json: true }))
    expect(r.err).toBe('')
    expect(r.out).toContain('Doe, Jane')
    expect(r.out).not.toContain('30')
  })
})
