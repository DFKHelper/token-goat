/** Regression: skill-body and skill-section printed a skill file's text with no secret hiding, and csv-query and xlsx-query under --json hid a cell by its value alone, so a plain value under a secret-named column showed. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import ExcelJS from 'exceljs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setSkillOutputsDirForTesting, storeOutput } from '../src/skill_cache.js'
import { runCliExitCode } from './helpers/run-cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// HAND-DERIVED from the published AWS access key id shape (AKIA plus 16 uppercase alphanumerics).
const KEY = 'AKIAIOSFODNN7EXAMPLE'
// HAND-DERIVED: a value no value-shaped pattern matches; only the column name marks it as a secret.
const PLAIN = 'hunter2plainvalue'

let dir: string
let outputsDir: string
let stdout: string[]
let writeSpy: WriteSpy

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-skill-table-secret-'))
  outputsDir = mkdtempSync(join(tmpdir(), 'tg-skill-table-outputs-'))
  setSkillOutputsDirForTesting(outputsDir)
  stdout = []
  writeSpy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  writeSpy.mockRestore()
  setSkillOutputsDirForTesting(null)
  rmSync(dir, { recursive: true, force: true })
  rmSync(outputsDir, { recursive: true, force: true })
})

async function runPrinted(argv: string[]): Promise<string> {
  stdout.length = 0
  expect(await runCliExitCode(argv)).toBe(0)
  return stdout.join('')
}

async function storeSkill(name: string, text: string): Promise<void> {
  const file = join(dir, `${name}.md`)
  writeFileSync(file, text, 'utf-8')
  await storeOutput('sess-w250', name, 'cached body', { sourcePath: file })
}

describe('skill-body and skill-section hide secrets', () => {
  it('skill-body hides a key in the skill text', async () => {
    await storeSkill('keyskill', `# Doc\n\n## Setup\nexport AWS_ACCESS_KEY_ID=${KEY}\n`)
    const printed = await runPrinted(['skill-body', 'keyskill'])
    expect(printed).toContain('## Setup')
    expect(printed).not.toContain(KEY)
  })

  it('skill-body --compact hides a key in the skill text', async () => {
    await storeSkill('keyskillc', `# Doc\n\n## Setup\nexport AWS_ACCESS_KEY_ID=${KEY}\n`)
    const printed = await runPrinted(['skill-body', 'keyskillc', '--compact'])
    expect(printed).not.toContain(KEY)
  })

  it('skill-section hides a key in the section text', async () => {
    await storeSkill('keysection', `# Doc\n\n## Setup\nexport AWS_ACCESS_KEY_ID=${KEY}\n\n## Other\nplain\n`)
    const printed = await runPrinted(['skill-section', 'keysection::Setup'])
    expect(printed).toContain('AWS_ACCESS_KEY_ID')
    expect(printed).not.toContain(KEY)
  })

  it('a skill without a secret prints exactly as before', async () => {
    const text = '# Doc\n\n## Setup\nrun the thing\n\n## Other\nplain\n'
    await storeSkill('cleanskill', text)
    expect(await runPrinted(['skill-body', 'cleanskill'])).toBe(text)
    expect(await runPrinted(['skill-section', 'cleanskill::Setup'])).toContain('run the thing')
  })
})

describe('csv-query and xlsx-query hide a value under a secret column name', () => {
  async function xlsxFile(): Promise<string> {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Data')
    ws.addRow(['user', 'password'])
    ws.addRow(['dana', PLAIN])
    const file = join(dir, 'book.xlsx')
    await wb.xlsx.writeFile(file)
    return file
  }

  function csvFile(): string {
    const file = join(dir, 'data.csv')
    writeFileSync(file, `user,password\ndana,${PLAIN}\n`)
    return file
  }

  it('csv-query --json hides the value', async () => {
    const printed = await runPrinted(['csv-query', csvFile(), '--json'])
    expect(printed).toContain('dana')
    expect(printed).not.toContain(PLAIN)
  })

  it('csv-query text hides the value', async () => {
    const printed = await runPrinted(['csv-query', csvFile()])
    expect(printed).toContain('dana')
    expect(printed).not.toContain(PLAIN)
  })

  it('xlsx-query --json hides the value', async () => {
    const printed = await runPrinted(['xlsx-query', await xlsxFile(), '--json'])
    expect(printed).toContain('dana')
    expect(printed).not.toContain(PLAIN)
  })

  it('xlsx-query text hides the value', async () => {
    const printed = await runPrinted(['xlsx-query', await xlsxFile()])
    expect(printed).toContain('dana')
    expect(printed).not.toContain(PLAIN)
  })

  it('a column without a secret name keeps its value', async () => {
    const file = join(dir, 'plain.csv')
    writeFileSync(file, `user,city\ndana,${PLAIN}\n`)
    expect(await runPrinted(['csv-query', file, '--json'])).toContain(PLAIN)
  })
})
