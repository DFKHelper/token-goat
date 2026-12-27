// HAND-DERIVED: PostgreSQL dollar quoting (https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-DOLLAR-QUOTING) says an identifier cannot start with a dollar sign and a tag opener directly after an identifier character is part of that identifier; the statements are made up. Work is counted as characters an indexOf call scans, never as time.
import { describe, expect, it } from 'vitest'

import { extractSql } from '../src/languages/sql_idx.js'

function names(sql: string): string[] {
  return extractSql(sql, 'x.sql').map((s) => s.name)
}

/** How many characters the indexOf calls on `sql` scan while the file is indexed. */
function indexOfScan(sql: string): number {
  let scanned = 0
  const target = new String(sql)
  const counted = new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown
      if (prop === 'indexOf') {
        return (needle: string, from?: number): number => {
          const at = t.indexOf(needle, from)
          scanned += (at === -1 ? t.length : at) - (from ?? 0)
          return at
        }
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value
    },
  }) as unknown as string
  extractSql(counted, 'x.sql')
  return scanned
}

describe('a dollar sign inside an identifier is no quote opener', () => {
  it('finds a table created between two identifiers that hold the same tag', () => {
    const got = names('CREATE TABLE one$t$x (a int);\nCREATE TABLE between_t (b int);\nCREATE TABLE two$t$y (c int);\n')
    expect(got).toContain('between_t')
  })

  it('finds a table after an identifier that ends in a dollar sign pair', () => {
    expect(names('CREATE TABLE a1$$ (a int);\nCREATE TABLE after_t (b int);\nCREATE TABLE b2$$ (c int);\n')).toContain('after_t')
  })
})

describe('a real dollar-quoted body stays hidden', () => {
  const body = (head: string, quote: string): string => `CREATE FUNCTION f() RETURNS int ${head}${quote} CREATE TABLE inside_t (a int); ${quote} LANGUAGE sql;\nCREATE TABLE outside_t (b int);\n`
  it.each([
    ['untagged after AS and a space', body('AS ', '$$')],
    ['tagged after AS and a space', body('AS ', '$body$')],
    ['untagged after AS and a line break', body('AS\n', '$$')],
    ['tagged after AS and a line break', body('AS\n', '$body$')],
  ])('%s', (_label, sql) => {
    const got = names(sql)
    expect(got).not.toContain('inside_t')
    expect(got).toContain('outside_t')
  })
})

describe('unmatched openers are cheap', () => {
  it('the same unmatched tag repeated scans the rest of the file once', () => {
    const sql = 'CREATE TABLE t0 (a int);\n' + ' $q$ x'.repeat(1500) + '\n'
    expect(indexOfScan(sql)).toBeLessThanOrEqual(8 * sql.length)
  })

  it('many different unmatched tags together scan a few times the file', () => {
    let sql = 'CREATE TABLE t0 (a int);\n'
    for (let k = 0; k < 1500; k++) sql += ` $q${k}$ x`
    expect(indexOfScan(sql)).toBeLessThanOrEqual(8 * sql.length)
  })
})
