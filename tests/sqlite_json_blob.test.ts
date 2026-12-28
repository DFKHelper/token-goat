/** sqlite-query --json prints a blob cell as the same "<blob N bytes>" text the table form prints, never one key per byte. Fixture is HAND-DERIVED: a 5-byte blob written with a parameter, the text form taken from formatSqliteCell in src/sqlite_query.ts. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runSqliteQuery } from '../src/read_inspect.js'
import Database from '../src/sqlite_driver.js'

describe('sqlite-query blob cells', () => {
  let dir = ''
  let written = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sqlite-json-blob-'))
    written = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { written += String(chunk); return true }) as typeof process.stdout.write)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  const dbWithBlob = (): string => {
    const file = join(dir, 'b.db')
    const db = new Database(file)
    db.exec('CREATE TABLE t (id INTEGER, data BLOB)')
    db.prepare('INSERT INTO t VALUES (?, ?)').run(1, Buffer.from([1, 2, 3, 4, 5]))
    db.close()
    return file
  }

  it('prints the byte count in --json as in the table form', () => {
    const file = dbWithBlob()
    expect(runSqliteQuery({ file, sql: 'SELECT * FROM t', json: true })).toBe(0)
    const parsed = JSON.parse(written.slice(written.indexOf('{'), written.lastIndexOf('}') + 1)) as { items: Array<{ id: number; data: unknown }> }
    expect(parsed.items[0]?.data).toBe('<blob 5 bytes>')
    expect(parsed.items[0]?.id).toBe(1)
  })

  it('prints the same text in the table form', () => {
    const file = dbWithBlob()
    expect(runSqliteQuery({ file, sql: 'SELECT * FROM t' })).toBe(0)
    expect(written).toContain('<blob 5 bytes>')
  })
})
