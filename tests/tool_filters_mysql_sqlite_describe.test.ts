// MySQLFilter and Sqlite3Filter print a table description or a plan whole, as PsqlFilter now does, and still cut a long SELECT result.
//
// Provenance: FORMAT-DERIVED. MySQL layouts are read off https://dev.mysql.com/doc/refman/8.0/en/show-columns.html (Field/Type/Null/Key/Default/Extra), https://dev.mysql.com/doc/refman/8.0/en/show-create-table.html (Table/Create Table, one multi-line cell) and https://dev.mysql.com/doc/refman/8.0/en/show-index.html (Table/Non_unique/Key_name ...). SQLite layouts are read off https://www.sqlite.org/pragma.html#pragma_table_info (cid, name, type, notnull, dflt_value, pk) and https://www.sqlite.org/eqp.html (QUERY PLAN tree). No real mysql or sqlite3 was at hand.

import { describe, expect, it } from 'vitest'
import { MySQLFilter, Sqlite3Filter } from '../src/tool_filters/db_clients.js'

function mysql(lines: string[]): string {
  return new MySQLFilter().apply(lines.join('\n'), '', 0, ['mysql', '-e', 'x']).text
}

function sqlite(lines: string[]): string {
  return new Sqlite3Filter().apply(lines.join('\n'), '', 0, ['sqlite3', 'a.db', 'x']).text
}

describe('MySQLFilter prints descriptions whole', () => {
  it('keeps every column of a DESCRIBE with over 20 columns', () => {
    const lines = ['+--------+---------+------+-----+---------+-------+', '| Field  | Type    | Null | Key | Default | Extra |', '+--------+---------+------+-----+---------+-------+']
    for (let i = 1; i <= 25; i++) lines.push(`| col${String(i).padStart(2, '0')} | int(11) | YES  |     | NULL    |       |`)
    lines.push('+--------+---------+------+-----+---------+-------+', '25 rows in set (0.00 sec)')
    const out = mysql(lines)
    for (let i = 1; i <= 25; i++) expect(out).toContain(`col${String(i).padStart(2, '0')}`)
    expect(out).not.toContain('showing first')
  })

  it('keeps every line of a SHOW CREATE TABLE cell over 20 lines', () => {
    const lines = ['+--------+---------------+', '| Table  | Create Table  |', '+--------+---------------+', '| orders | CREATE TABLE `orders` (']
    for (let i = 1; i <= 25; i++) lines.push(`  \`col${String(i).padStart(2, '0')}\` int(11) DEFAULT NULL,`)
    lines.push(') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 |', '+--------+---------------+', '1 row in set (0.00 sec)')
    const out = mysql(lines)
    for (let i = 1; i <= 25; i++) expect(out).toContain(`\`col${String(i).padStart(2, '0')}\` int(11)`)
    expect(out).toContain('ENGINE=InnoDB')
  })

  it('still cuts a 500-row SELECT result and keeps header, first rows and footer', () => {
    const lines = ['+------+-------+', '| id   | name  |', '+------+-------+']
    for (let i = 1; i <= 500; i++) lines.push(`| ${String(i).padStart(4, '0')} | user${i} |`)
    lines.push('+------+-------+', '500 rows in set (0.01 sec)')
    const out = mysql(lines)
    expect(out).toContain('showing first')
    expect(out).toContain('| id   | name  |')
    expect(out).toContain('user1 |')
    expect(out).toContain('500 rows in set')
    expect(out).not.toContain('user400')
  })

  it('still cuts a 500-row SELECT result whose column is named Field', () => {
    const lines = ['+-------+', '| Field |', '+-------+']
    for (let i = 1; i <= 500; i++) lines.push(`| f${i} |`)
    lines.push('+-------+', '500 rows in set (0.01 sec)')
    expect(mysql(lines)).toContain('showing first')
  })
})

describe('Sqlite3Filter prints descriptions and plans whole', () => {
  it('keeps every column of PRAGMA table_info with headers on and over 20 columns', () => {
    const lines = ['cid|name|type|notnull|dflt_value|pk']
    for (let i = 0; i < 25; i++) lines.push(`${i}|col${String(i).padStart(2, '0')}|INTEGER|0||${i === 0 ? 1 : 0}`)
    const out = sqlite(lines)
    for (let i = 0; i < 25; i++) expect(out).toContain(`col${String(i).padStart(2, '0')}`)
    expect(out).not.toContain('showing first')
  })

  it('keeps every column of PRAGMA table_info without headers', () => {
    const lines: string[] = []
    for (let i = 0; i < 25; i++) lines.push(`${i}|col${String(i).padStart(2, '0')}|INTEGER|0||${i === 0 ? 1 : 0}`)
    const out = sqlite(lines)
    for (let i = 0; i < 25; i++) expect(out).toContain(`col${String(i).padStart(2, '0')}`)
  })

  it('keeps every line of an EXPLAIN QUERY PLAN tree over 20 lines', () => {
    const lines = ['QUERY PLAN']
    for (let i = 1; i <= 25; i++) lines.push(`${i === 25 ? '`' : '|'}--SEARCH t${i} USING INTEGER PRIMARY KEY (rowid=?)`)
    const out = sqlite(lines)
    for (let i = 1; i <= 25; i++) expect(out).toContain(`SEARCH t${i} USING`)
  })

  it('still cuts a 500-row result and keeps the first and last rows', () => {
    const lines: string[] = []
    for (let i = 1; i <= 500; i++) lines.push(`${i}|user${i}`)
    const out = sqlite(lines)
    expect(out).toContain('showing first')
    expect(out).toContain('1|user1')
    expect(out).toContain('500|user500')
    expect(out).not.toContain('250|user250')
  })

  it('still cuts a 500-row result whose first column is a count and rows only look like table_info in part', () => {
    const lines: string[] = []
    for (let i = 0; i < 500; i++) lines.push(`${i}|col${i}|INTEGER|7||0`)
    expect(sqlite(lines)).toContain('showing first')
  })
})
