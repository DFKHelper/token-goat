// PROVENANCE: HAND-DERIVED. Every file is written out in full below and each expected text is the digits typed in it; an OOXML cell holds its number as the text of <v> (ECMA-376 Part 1 18.3.1.96), so a workbook with <v>1234567890123456789</v> is how a writer that stores plain integers spells it (not run through Excel, which keeps 15 digits).
import { zipSync } from 'fflate'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { runConfigGet, runSqliteQuery } from '../src/read_inspect.js'
import { runCsvQuery, runJsonQuery, runXmlQuery, runYamlQuery } from '../src/read_structured_data.js'
import Database from '../src/sqlite_driver.js'
import { queryCsv } from '../src/csv_query.js'
import { headSheet, querySheet } from '../src/xlsx_extract.js'
import { readXlsxWorkbook } from '../src/xlsx_reader.js'

const BIG = '1234567890123456789'
const BIG2 = '1234567890123456790'
const EDGE = '9007199254740993'

let dir: string
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-longids-'))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})
afterEach(() => {
  vi.restoreAllMocks()
})

function write(name: string, text: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, text, 'utf-8')
  return file
}

/** The stdout and exit code of a reader that prints. */
function printed(run: () => number): { code: number; out: string } {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write)
  const code = run()
  vi.restoreAllMocks()
  return { code, out }
}

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

/** A one-sheet workbook; `rows` are the raw XML of each `<c>` after the header row, one string per row. */
function workbook(cells: string[]): string {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
  const rows = cells.map((c, i) => `<row r="${i + 2}">${c}</row>`).join('')
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    'xl/workbook.xml': enc(`<workbook xmlns="${MAIN}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': enc('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/styles.xml': enc(`<styleSheet xmlns="${MAIN}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
    'xl/worksheets/sheet1.xml': enc(`<worksheet xmlns="${MAIN}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c></row>${rows}</sheetData></worksheet>`),
  }
  const file = path.join(dir, `wb-${Math.random().toString(36).slice(2)}.xlsx`)
  fs.writeFileSync(file, Buffer.from(zipSync(files)))
  return file
}

describe('a workbook keeps the digits of a long integer', () => {
  const file = (): string => workbook([`<c r="A2"><v>${BIG}</v></c>`, `<c r="A3"><v>${BIG2}</v></c>`])

  it('shows two ids that differ in the last digit as two ids', async () => {
    const text = await headSheet(file(), 'S', 5)
    expect(text).toContain(BIG)
    expect(text).toContain(BIG2)
  })

  it('filters on the exact id', async () => {
    const f = file()
    const one = await querySheet(f, 'S', { wheres: [{ column: 'id', op: '=', value: BIG }] })
    expect(one.rows).toEqual([[BIG]])
    const other = await querySheet(f, 'S', { wheres: [{ column: 'id', op: '=', value: BIG2 }] })
    expect(other.rows).toEqual([[BIG2]])
    const above = await querySheet(f, 'S', { wheres: [{ column: 'id', op: '>', value: BIG }] })
    expect(above.rows).toEqual([[BIG2]])
  })

  it('keeps a date, a decimal and an exponent as they read before', async () => {
    const f = workbook([`<c r="A2" s="1"><v>45292</v></c>`, `<c r="A3"><v>0.5</v></c>`, `<c r="A4"><v>1E+20</v></c>`, `<c r="A5"><v>42</v></c>`])
    const text = await headSheet(f, 'S', 9)
    expect(text).toContain('2024-01-01')
    expect(text).toContain('0.5')
    expect(text).toContain('100000000000000000000')
    expect(text).not.toContain('1E+20')
    const ws = (await readXlsxWorkbook(f)).getWorksheet('S')
    expect(ws?.getCell('A5').value).toBe(42)
    expect(ws?.getCell('A3').value).toBe(0.5)
  })
})

describe('a CSV filter compares long ids exactly', () => {
  const csv = `id\n9007199254740992\n${EDGE}\n9007199254740994\n`
  function ids(where: string): string[] {
    const m = /^id(>=|<=|!=|>|<|=)(.*)$/.exec(where)!
    return queryCsv(csv, { wheres: [{ column: 'id', op: m[1] as '>=', value: m[2] as string }] }).rows.map((r) => r[0] as string)
  }

  it('> returns only what is above', () => {
    expect(ids('id>9007199254740992')).toEqual([EDGE, '9007199254740994'])
  })
  it('<= does not take in the next id', () => {
    expect(ids('id<=9007199254740992')).toEqual(['9007199254740992'])
  })
  it('>= and < split the same way', () => {
    expect(ids(`id>=${EDGE}`)).toEqual([EDGE, '9007199254740994'])
    expect(ids(`id<${EDGE}`)).toEqual(['9007199254740992'])
  })
  it('= and != name one id', () => {
    expect(ids(`id=${EDGE}`)).toEqual([EDGE])
    expect(ids(`id!=${EDGE}`)).toEqual(['9007199254740992', '9007199254740994'])
  })
  it('a number with a decimal or a currency sign still compares as a number', () => {
    const rows = queryCsv('v\n2.5\n10\n1E+3\n', { wheres: [{ column: 'v', op: '>', value: '3' }] }).rows
    expect(rows.map((r) => r[0])).toEqual(['10', '1E+3'])
  })
})

describe('every structured reader keeps 1234567890123456789', () => {
  const readers: Array<[string, () => string]> = [
    ['JSON', () => printed(() => runJsonQuery({ file: write('r.json', `{"id": ${BIG}}`), path: 'id' })).out],
    ['JSONC', () => printed(() => runJsonQuery({ file: write('r.jsonc', `{\n// c\n"id": ${BIG}}`), path: 'id' })).out],
    ['YAML', () => printed(() => runYamlQuery({ file: write('r.yaml', `id: ${BIG}\n`), path: 'id' })).out],
    ['TOML', () => printed(() => runConfigGet({ file: write('r.toml', `[owner]\nid = ${BIG}\n`), key: 'owner.id' })).out],
    ['CSV', () => printed(() => runCsvQuery({ file: write('r.csv', `id\n${BIG}\n`) })).out],
    ['XML', () => printed(() => runXmlQuery({ file: write('r.xml', `<root><id>${BIG}</id></root>`), path: 'root.id' })).out],
    [
      'SQLite',
      () => {
        const file = path.join(dir, `r-${Math.random().toString(36).slice(2)}.db`)
        const db = new Database(file)
        db.exec('CREATE TABLE t (id INTEGER)')
        db.prepare('INSERT INTO t VALUES (?)').run(BigInt(BIG))
        db.close()
        return printed(() => runSqliteQuery({ file, sql: 'SELECT id FROM t' })).out
      },
    ],
  ]
  it.each(readers)('%s', (_name, read) => {
    expect(read()).toContain(BIG)
  })
  it('XLSX', async () => {
    expect(await headSheet(workbook([`<c r="A2"><v>${BIG}</v></c>`]), 'S', 3)).toContain(BIG)
  })
})
