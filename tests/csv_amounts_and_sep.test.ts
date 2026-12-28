import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { profileCsv, queryCsv } from '../src/csv_query.js'
import { runCsvQuery } from '../src/read_structured_data.js'

// Provenance: HAND-DERIVED. The rows are written out by hand in the forms a spreadsheet export prints an amount (a thousands comma inside quotes, a currency sign, brackets for a negative, a minus after the sign) and the form it must not take for one (1,5 is a decimal comma). The zip column is a US ZIP code, which keeps its leading zero. The `sep=` first line is the one Excel writes ahead of a semicolon-separated export.
const MONEY = `zip,amount,city
00501,"1,234.50",Holtsville
10001,900.00,New York
02108,"$2,000.00",Boston
60601,50.00,Chicago
11111,"(450.00)",Queens
22222,-$75,Reston
55555,,Blank
`
// Two cells that are no number: a decimal comma and a word.
const MONEY_WITH_TEXT = `${MONEY}33333,"1,5",Miami\n44444,n/a,Nowhere\n`

const cities = (content: string, where: string): string[] => queryCsv(content, { wheres: [{ column: 'amount', op: where.startsWith('>=') ? '>=' : where.startsWith('<=') ? '<=' : (where[0] as '>' | '<'), value: where.replace(/^[<>]=?/, '') }] }).rows.map((r) => r[2] as string)

describe('csv-query compares amounts as numbers', () => {
  it('reads a currency sign, a thousands comma and brackets as part of a number', () => {
    expect(cities(MONEY, '>500')).toEqual(['Holtsville', 'New York', 'Boston'])
    expect(cities(MONEY, '<0')).toEqual(['Queens', 'Reston'])
    expect(cities(MONEY, '>=900')).toEqual(['Holtsville', 'New York', 'Boston'])
    expect(cities(MONEY, '<=50')).toEqual(['Chicago', 'Queens', 'Reston'])
  })

  it('also reads such a value on the filter side', () => {
    expect(cities(MONEY, '>$1,000')).toEqual(['Holtsville', 'Boston'])
  })

  it('keeps equality textual', () => {
    const eq = (value: string): string[] => queryCsv(MONEY, { wheres: [{ column: 'amount', op: '=', value }] }).rows.map((r) => r[2] as string)
    expect(eq('1,234.50')).toEqual(['Holtsville'])
    expect(eq('1234.5')).toEqual([])
    expect(eq('900')).toEqual([])
  })

  it('counts the non-empty cells that could not be read as numbers, a decimal comma among them', () => {
    const result = queryCsv(MONEY_WITH_TEXT, { wheres: [{ column: 'amount', op: '>', value: '500' }] })
    expect(result.textCompared).toEqual([{ column: 'amount', count: 2 }])
    expect(queryCsv(MONEY, { wheres: [{ column: 'amount', op: '>', value: '500' }] }).textCompared).toEqual([])
    expect(queryCsv(MONEY, { wheres: [{ column: 'amount', op: '=', value: '900.00' }] }).textCompared).toEqual([])
    expect(queryCsv(MONEY, { wheres: [{ column: 'city', op: '~=', value: 'a' }] }).textCompared).toEqual([])
  })
})

describe('csv-query names the cells it compared as text on standard error', () => {
  const dirs: string[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('prints one line with the column and the count, and nothing when every cell is a number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-csv-amount-'))
    dirs.push(dir)
    const file = join(dir, 'money.csv')
    writeFileSync(file, MONEY_WITH_TEXT)
    const err: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(runCsvQuery({ file, where: ['amount>500'] })).toBe(0)
    const notes = err.join('').split('\n').filter((l) => l !== '')
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('amount')
    expect(notes[0]).toContain('2')
    err.length = 0
    writeFileSync(file, 'amount\n5\n$6\n')
    expect(runCsvQuery({ file, where: ['amount>1'] })).toBe(0)
    expect(err.join('')).toBe('')
  })
})

describe('a sep= first line', () => {
  const SEP = 'sep=;\nname;city\nAnna;Köln\nRené;Paris\n'

  it('sets the separator and is not the header', () => {
    const result = queryCsv(SEP, {})
    expect(result.header).toEqual(['name', 'city'])
    expect(result.rows).toEqual([['Anna', 'Köln'], ['René', 'Paris']])
    expect(queryCsv(`\uFEFF${SEP}`, {}).header).toEqual(['name', 'city'])
    expect(queryCsv(SEP.replace(/\n/g, '\r\n'), {}).rows).toHaveLength(2)
  })

  it('profiles the columns under it, and a header-only file still names them', () => {
    expect(profileCsv(SEP).map((p) => p.name)).toEqual(['name', 'city'])
    expect(queryCsv('sep=;\nname;city\n', { columns: ['city'] }).header).toEqual(['city'])
  })

  it('leaves a first line that only looks similar alone', () => {
    expect(queryCsv('sep=ab,x\n1,2\n', {}).header).toEqual(['sep=ab', 'x'])
  })
})

describe('csv-profile keeps a number as written', () => {
  it('prints 00501 as 00501 for the minimum of a ZIP column, and still orders by value', () => {
    const zip = profileCsv(MONEY).find((p) => p.name === 'zip')
    expect(zip).toMatchObject({ inferredType: 'number', min: '00501', max: '60601' })
    const prices = profileCsv('p\n1.50\n10.5\n2.0\n').find((p) => p.name === 'p')
    expect(prices).toMatchObject({ min: '1.50', max: '10.5' })
  })
})
