/** A printed table reads the settings files a fixed number of times however many rows it has, and masks only the rows the output cap can keep. Counts work and never time: the settings reader and the masking function are wrapped with counters. Fixtures are HAND-DERIVED: a plain value in a `password` column is masked by the key-anchored rule, computed from the rule's own doc in fence_cap.ts, not from output of a real run. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConfigProject from '../src/config_project.js'
import type * as RedactOrWithhold from '../src/redact_or_withhold.js'

const counts = vi.hoisted(() => ({ settingsReads: 0, masked: 0 }))

vi.mock('../src/config_project.js', async (importOriginal) => {
  const original = await importOriginal<typeof ConfigProject>()
  return { ...original, readConfigText: (p: string) => { counts.settingsReads++; return original.readConfigText(p) } }
})
vi.mock('../src/redact_or_withhold.js', async (importOriginal) => {
  const original = await importOriginal<typeof RedactOrWithhold>()
  return { ...original, redactOrWithhold: (...args: Parameters<typeof original.redactOrWithhold>) => { counts.masked++; return original.redactOrWithhold(...args) } }
})

const { runCsvQuery } = await import('../src/read_structured_data.js')
const { runSqliteQuery } = await import('../src/read_inspect.js')
const { loadConfig } = await import('../src/config.js')
const { default: Database } = await import('../src/sqlite_driver.js')

const KEPT_SECRET = 'Tr0ub4dor-kept-77'
const DROPPED_SECRET = 'Zq9dropped-secret-31'

function csvOf(rows: number): string {
  const lines = ['user,password,note']
  for (let i = 0; i < rows; i++) lines.push(`user${i},${i === 1 ? KEPT_SECRET : i === rows - 1 ? DROPPED_SECRET : `pw-${i}`},note number ${i}`)
  return lines.join('\n') + '\n'
}

describe('csv-query reads the settings once and masks what it can print', () => {
  let dir: string
  let written = ''
  let dbCount = 0
  const savedBudget = process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS']
  beforeEach(() => {
    // The smallest cap the settings allow, so 500 rows already overrun it.
    process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = '1000'
    dir = mkdtempSync(join(tmpdir(), 'tg-settings-once-'))
    written = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { written += String(chunk); return true }) as typeof process.stdout.write)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (savedBudget === undefined) delete process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS']
    else process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = savedBudget
    rmSync(dir, { recursive: true, force: true })
  })

  function run(rows: number, json: boolean): { reads: number; masked: number; out: string } {
    const file = join(dir, `data-${rows}.csv`)
    writeFileSync(file, csvOf(rows))
    counts.settingsReads = 0
    counts.masked = 0
    written = ''
    expect(runCsvQuery({ file, ...(json ? { json: true } : {}) })).toBe(0)
    return { reads: counts.settingsReads, masked: counts.masked, out: written }
  }

  it('reads the settings the same number of times for 10 rows and for 2,000', () => {
    for (const json of [false, true]) {
      const small = run(10, json)
      const large = run(2000, json)
      expect(large.reads).toBe(small.reads)
    }
  })

  it('masks about the rows the cap keeps, not every row, with the same count at 500 and 2,000 rows', () => {
    for (const json of [false, true]) {
      const mid = run(500, json)
      const large = run(2000, json)
      expect(large.masked).toBe(mid.masked)
      expect(large.masked).toBeLessThan(2000)
    }
  })

  it('keeps a secret in a printed row masked and never prints one in a dropped row', () => {
    for (const json of [false, true]) {
      const { out } = run(2000, json)
      expect(out).not.toContain(KEPT_SECRET)
      expect(out).not.toContain(DROPPED_SECRET)
      expect(out).toContain('[REDACTED:')
      // The rows left out are still counted: the total survives in both forms.
      expect(out).toMatch(json ? /"totalCount":\s*2000/ : /of 2\d{3} lines|2000/)
    }
  })

  it('does the same for sqlite-query, text and --json', () => {
    const dbOf = (rows: number): string => {
      const file = join(dir, `rows-${rows}-${++dbCount}.db`)
      const db = new Database(file)
      db.exec('CREATE TABLE t (user TEXT, password TEXT, note TEXT)')
      const insert = db.prepare('INSERT INTO t VALUES (?, ?, ?)')
      db.exec('BEGIN')
      for (let i = 0; i < rows; i++) insert.run(`user${i}`, i === 1 ? KEPT_SECRET : i === rows - 1 ? DROPPED_SECRET : `pw-${i}`, `note number ${i}`)
      db.exec('COMMIT')
      db.close()
      return file
    }
    const sqlite = (rows: number, json: boolean): { reads: number; masked: number; out: string } => {
      const file = dbOf(rows)
      counts.settingsReads = 0
      counts.masked = 0
      written = ''
      expect(runSqliteQuery({ file, sql: 'SELECT * FROM t', ...(json ? { json: true } : {}) })).toBe(0)
      return { reads: counts.settingsReads, masked: counts.masked, out: written }
    }
    for (const json of [false, true]) {
      const small = sqlite(10, json)
      const mid = sqlite(500, json)
      const large = sqlite(2000, json)
      expect(large.reads).toBe(small.reads)
      expect(large.masked).toBe(mid.masked)
      expect(large.masked).toBeLessThan(2000)
      expect(large.out).not.toContain(KEPT_SECRET)
      expect(large.out).not.toContain(DROPPED_SECRET)
    }
  })

  it('holds no settings after a command: a changed setting counts at the next call', () => {
    const before = loadConfig().overflow_guard.max_tokens
    run(10, false)
    process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = '2000'
    expect(before).toBe(1000)
    expect(loadConfig().overflow_guard.max_tokens).toBe(2000)
    // A second command reads the new value, not the one the first held.
    const wide = run(2000, false)
    process.env['TOKEN_GOAT_OVERFLOW_MAX_TOKENS'] = '1000'
    const narrow = run(2000, false)
    expect(wide.out.length).toBeGreaterThan(narrow.out.length)
  })

  it('leaves a small file untouched by the row bound: every secret masked', () => {
    const { out } = run(10, false)
    expect(out).not.toContain(KEPT_SECRET)
    expect(out).toContain('user9')
  })
})
