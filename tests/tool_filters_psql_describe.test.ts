// PsqlFilter prints a table description (\d) and a query plan whole, and still cuts a long SELECT result.
//
// Provenance: FORMAT-DERIVED. The layout of \d output (title line, Column/Type header, Indexes: and Foreign-key constraints: sections) and of EXPLAIN output (a QUERY PLAN header) is read off the PostgreSQL documentation: https://www.postgresql.org/docs/current/app-psql.html (the \d meta-command) and https://www.postgresql.org/docs/current/using-explain.html (plan output). No real psql was at hand.

import { describe, expect, it } from 'vitest'
import { PsqlFilter } from '../src/tool_filters/db_clients.js'

function run(lines: string[]): string {
  return new PsqlFilter().apply(lines.join('\n'), '', 0, ['psql', '-c', 'x']).text
}

function describeTable(columns: number): { lines: string[]; mustKeep: string[] } {
  const lines = [
    '                       Table "public.orders"',
    '  Column  |  Type   | Collation | Nullable | Default',
    '----------+---------+-----------+----------+---------',
  ]
  const mustKeep: string[] = []
  for (let i = 1; i <= columns; i++) {
    const row = ` col${String(i).padStart(2, '0')}     | integer |           |          |`
    lines.push(row)
    mustKeep.push(row)
  }
  const tail = [
    'Indexes:',
    '    "orders_pkey" PRIMARY KEY, btree (col01)',
    '    "orders_col02_idx" btree (col02)',
    'Foreign-key constraints:',
    '    "orders_col03_fk" FOREIGN KEY (col03) REFERENCES customers(id)',
  ]
  lines.push(...tail)
  mustKeep.push(...tail)
  return { lines, mustKeep }
}

describe('PsqlFilter prints descriptions and plans whole', () => {
  it('keeps every column, index and constraint of a table with over 20 columns', () => {
    const { lines, mustKeep } = describeTable(25)
    const out = run(lines)
    for (const want of mustKeep) expect(out).toContain(want)
    expect(out).not.toContain('showing first')
  })

  it('keeps every line of a query plan with over 20 lines', () => {
    const plan = ['                              QUERY PLAN', '--------------------------------------------------------------------']
    for (let i = 1; i <= 30; i++) plan.push(`   ->  Index Scan using t${i}_idx on t${i}  (cost=0.15..8.17 rows=1 width=4)`)
    plan.push('(30 rows)')
    const out = run(plan)
    for (let i = 1; i <= 30; i++) expect(out).toContain(`Index Scan using t${i}_idx on t${i}`)
    expect(out).toContain('(30 rows)')
    expect(out).not.toContain('showing first')
  })

  it('still cuts a 500-row SELECT result and keeps the header, first rows and footer', () => {
    const sel = ['  id  |  name', '------+--------']
    for (let i = 1; i <= 500; i++) sel.push(` ${String(i).padStart(4, '0')} | user${i}`)
    sel.push('(500 rows)')
    const out = run(sel)
    expect(out).toContain('showing first')
    expect(out).toContain('  id  |  name')
    expect(out).toContain(' 0001 | user1')
    expect(out).toContain('(500 rows)')
    expect(out).not.toContain('user400')
  })

  it('still cuts a 500-row SELECT result when a value reads like a description title', () => {
    const sel = ['  id  |  name', '------+--------', ' 0000 | Table "public.orders"']
    for (let i = 1; i <= 500; i++) sel.push(` ${String(i).padStart(4, '0')} | user${i}`)
    sel.push('(501 rows)')
    const out = run(sel)
    expect(out).toContain('showing first')
    expect(out).not.toContain('user400')
  })

  it('still cuts a 500-row SELECT result whose columns are named Column and Type', () => {
    const sel = ['Some notice', ' Column | Type', '--------+------']
    for (let i = 1; i <= 500; i++) sel.push(` c${i} | t${i}`)
    sel.push('(500 rows)')
    const out = run(sel)
    expect(out).toContain('showing first')
    expect(out).not.toContain('c400')
  })

  it('still cuts a 500-row SELECT result whose title-like line precedes a non-description header', () => {
    const sel = ['Table "public.orders"', '  id  |  name', '------+--------']
    for (let i = 1; i <= 500; i++) sel.push(` ${String(i).padStart(4, '0')} | user${i}`)
    sel.push('(500 rows)')
    const out = run(sel)
    expect(out).toContain('showing first')
  })
})
