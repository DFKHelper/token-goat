/** Regression: sqlite-query, xlsx-head, xlsx-columns, xlsx-range, docx-tables and csv-profile printed a plain value under a secret-named column, because no cell was judged with its column name; csv-query and xlsx-query already hid it. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import ExcelJS from 'exceljs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import Database from '../src/sqlite_driver.js'
import { buildDocxWithTableFixture } from './helpers/ooxml_fixtures.js'
import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// HAND-DERIVED: a value no value-shaped pattern matches; only the column name marks it as a secret.
const PLAIN = 'hunter2plainvalue'
const ORDINARY = 'harborcityname'

let dir: string
let stdout: string[]
let writeSpy: WriteSpy

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-result-columns-'))
  stdout = []
  writeSpy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  writeSpy.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

async function printed(argv: string[]): Promise<string> {
  stdout.length = 0
  expect(await runCliExitCode(argv)).toBe(0)
  return stdout.join('')
}

async function xlsxFile(): Promise<string> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.addRow(['user', 'password', 'city'])
  ws.addRow(['dana', PLAIN, ORDINARY])
  const file = join(dir, 'book.xlsx')
  await wb.xlsx.writeFile(file)
  return file
}

describe('a cell is judged with its column name', () => {
  it('sqlite-query hides a password column, text and json, and keeps the others', async () => {
    const file = join(dir, 'app.db')
    const db = new Database(file)
    db.exec('CREATE TABLE users (email TEXT, password TEXT, city TEXT)')
    db.prepare('INSERT INTO users VALUES (?, ?, ?)').run('dana@example.com', PLAIN, ORDINARY)
    db.close()
    for (const extra of [[], ['--json']]) {
      const out = await printed(['sqlite-query', file, 'SELECT email, password, city FROM users', ...extra])
      expect(out).not.toContain(PLAIN)
      expect(out).toContain(ORDINARY)
    }
  })

  it('xlsx-head hides the value and keeps the others', async () => {
    const out = await printed(['xlsx-head', await xlsxFile()])
    expect(out).not.toContain(PLAIN)
    expect(out).toContain(ORDINARY)
    expect(out).toContain('password')
  })

  it('xlsx-columns hides a sample value, text and json', async () => {
    const file = await xlsxFile()
    for (const extra of [[], ['--json']]) {
      const out = await printed(['xlsx-columns', file, ...extra])
      expect(out).not.toContain(PLAIN)
      expect(out).toContain(ORDINARY)
    }
  })

  it('xlsx-range hides the value and keeps the others', async () => {
    const out = await printed(['xlsx-range', await xlsxFile(), '--range', 'A1:C2'])
    expect(out).not.toContain(PLAIN)
    expect(out).toContain(ORDINARY)
  })

  it('xlsx-range hides the value when the range starts below the header row', async () => {
    const out = await printed(['xlsx-range', await xlsxFile(), '--range', 'B2:C2'])
    expect(out).not.toContain(PLAIN)
    expect(out).toContain(ORDINARY)
  })

  it('docx-tables hides a cell under a secret-named header, text and json', async () => {
    const file = join(dir, 't.docx')
    writeFileSync(file, buildDocxWithTableFixture([[['user', 'password', 'city'], ['dana', PLAIN, ORDINARY]]]))
    for (const extra of [[], ['--json']]) {
      const out = await printed(['docx-tables', file, ...extra])
      expect(out).not.toContain(PLAIN)
      expect(out).toContain(ORDINARY)
    }
  })

  it('csv-profile hides the range and top values of a password column', async () => {
    const file = join(dir, 'p.csv')
    writeFileSync(file, `user,password,city\ndana,${PLAIN},${ORDINARY}\nlee,${PLAIN},${ORDINARY}\n`)
    const out = await printed(['csv-profile', file])
    expect(out).not.toContain(PLAIN)
    expect(out).toContain(ORDINARY)
  })
})
