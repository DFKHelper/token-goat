import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb, getDb, SCHEMA_VERSION } from '../src/db.js'
import { DOTENV_VALUE_PLACEHOLDER, redactDotenvValues, redactIfDotenv } from '../src/dotenv_redact.js'
import { clearModuleCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'

// Provenance: HAND-DERIVED. The dotenv comment syntax (a `#` or `;` mark, then text) is what dotenv parsers skip, so a commented-out assignment is a real secret someone switched off; the key names and values are made up.
describe('redactDotenvValues masks the value of a commented-out assignment', () => {
  it.each([
    ['# SMTP_PASS=hunter2', `# SMTP_PASS=${DOTENV_VALUE_PLACEHOLDER}`],
    ['; LICENSE=abc', `; LICENSE=${DOTENV_VALUE_PLACEHOLDER}`],
    ['#export TOKEN_X=abc', `#export TOKEN_X=${DOTENV_VALUE_PLACEHOLDER}`],
    ['#TOKEN_X=abc', `#TOKEN_X=${DOTENV_VALUE_PLACEHOLDER}`],
    ['  ##  DB_URL = postgres://u:p@h/db', `  ##  DB_URL = ${DOTENV_VALUE_PLACEHOLDER}`],
  ])('keeps the key and masks the value of %s', (line, want) => {
    expect(redactDotenvValues(line)).toBe(want)
  })

  it.each(['# Set the port below', '# see https://example.com/?a=b for help', '# KEY=', '#', '; plain note', '# a note: with a colon'])('leaves %s alone', (line) => {
    expect(redactDotenvValues(line)).toBe(line)
  })

  it('does not let a commented assignment open a multi-line value on the lines after it', () => {
    const out = redactDotenvValues('# OLD="abc\nB=2\n# C=\\\nD=4').split('\n')
    expect(out).toEqual([`# OLD=${DOTENV_VALUE_PLACEHOLDER}`, `B=${DOTENV_VALUE_PLACEHOLDER}`, `# C=${DOTENV_VALUE_PLACEHOLDER}`, `D=${DOTENV_VALUE_PLACEHOLDER}`])
  })

  it('keeps a CRLF file CRLF and reaches the value through redactIfDotenv for a dotenv path only', () => {
    expect(redactIfDotenv('/p/.env', '# K=secret1\r\nX=1\r\n')).toBe(`# K=${DOTENV_VALUE_PLACEHOLDER}\r\nX=${DOTENV_VALUE_PLACEHOLDER}\r\n`)
    expect(redactIfDotenv('/p/notes.md', '# K=secret1')).toBe('# K=secret1')
  })
})

const tmpDirs: string[] = []
afterEach(() => {
  clearModuleCaches()
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('the upgrade clears chunks stored before commented values were masked', () => {
  it('drops the chunks of a dotenv file from a v20 index once, and leaves other files alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dotenvmig-'))
    tmpDirs.push(dir)
    const p = path.join(dir, 'index.db')
    getDb(p)
    closeDb(p)
    const raw = new Database(p)
    raw.function('TG_LOWER', { deterministic: true }, (value: unknown) => (value === null ? null : String(value).toLowerCase()))
    const ins = raw.prepare("INSERT INTO chunks (file_path, start_line, end_line, text, kind) VALUES (?, 1, 2, ?, 'text')")
    ins.run('/w/app/.env', '# SMTP_PASS=hunter2')
    ins.run('/w/app/readme.md', 'hello')
    raw.pragma(`user_version = ${SCHEMA_VERSION - 1}`)
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    expect(db.prepare('SELECT file_path FROM chunks ORDER BY file_path').all()).toEqual([{ file_path: '/w/app/readme.md' }])
  })
})
