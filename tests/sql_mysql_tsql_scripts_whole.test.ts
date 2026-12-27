/** SQL: a MySQL delimiter of two dollar signs is no PostgreSQL quote, a T-SQL temporary table name is no MySQL comment, and a T-SQL procedure ends at its last end even without a semicolon. */
import { describe, expect, it } from 'vitest'

import { extractSql } from '../src/languages/sql_idx.js'

function spans(lines: string[]): string[] {
  return extractSql(lines.join('\n'), 'x.sql').map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('MySQL DELIMITER $$ scripts', () => {
  // HAND-DERIVED: line numbers counted by hand; DELIMITER is the mysql client command documented at https://dev.mysql.com/doc/refman/8.4/en/mysql-commands.html.
  it('lists both procedures and every table after them', () => {
    const got = spans([
      'CREATE TABLE first_t (id INT);', // 1
      'DELIMITER $$', // 2
      'CREATE PROCEDURE a()', // 3
      'BEGIN', // 4
      '  SELECT 1;', // 5
      'END$$', // 6
      'CREATE PROCEDURE b()', // 7
      'BEGIN', // 8
      '  SELECT 2;', // 9
      'END$$', // 10
      'DELIMITER ;', // 11
      'CREATE TABLE after1 (id INT);', // 12
      'CREATE TABLE after2 (id INT);', // 13
    ])
    expect(got).toContain('sql_procedure a 3-6')
    expect(got).toContain('sql_procedure b 7-10')
    expect(got).toContain('sql_table after1 12-12')
    expect(got).toContain('sql_table after2 13-13')
    expect(got).toContain('sql_table first_t 1-1')
  })

  it('still masks a PostgreSQL function body in untagged and tagged dollar quotes', () => {
    const got = spans([
      'CREATE FUNCTION f() RETURNS int AS $$', // 1
      'BEGIN', // 2
      '  -- CREATE TABLE ghost1 (id int);', // 3
      "  EXECUTE 'CREATE TABLE ghost2 (id int)';", // 4
      '  RETURN 1;', // 5
      'END;', // 6
      '$$ LANGUAGE plpgsql;', // 7
      'CREATE FUNCTION g() RETURNS int AS $body$', // 8
      '  SELECT 1; CREATE TABLE ghost3 (id int);', // 9
      '$body$ LANGUAGE sql;', // 10
      'CREATE TABLE real_t (id int);', // 11
    ])
    expect(got.filter((s) => s.includes('ghost'))).toEqual([])
    expect(got).toContain('sql_table real_t 11-11')
    expect(got.some((s) => s.startsWith('sql_function f '))).toBe(true)
    expect(got.some((s) => s.startsWith('sql_function g '))).toBe(true)
  })

  it('masks a dollar-quoted body again after DELIMITER ; resets the delimiter', () => {
    const got = spans([
      'DELIMITER $$', // 1
      'CREATE PROCEDURE a()', // 2
      'BEGIN', // 3
      '  SELECT 1;', // 4
      'END$$', // 5
      'DELIMITER ;', // 6
      'CREATE FUNCTION g() RETURNS int AS $$', // 7
      '  SELECT 1; CREATE TABLE ghost (id int);', // 8
      '$$ LANGUAGE sql;', // 9
      'CREATE TABLE real_t (id int);', // 10
    ])
    expect(got.filter((s) => s.includes('ghost'))).toEqual([])
    expect(got).toContain('sql_procedure a 2-5')
    expect(got).toContain('sql_table real_t 10-10')
  })

  it('does not blank the rest of the file at a dollar quote nothing closes', () => {
    const got = spans(['SELECT $$ oops;', 'CREATE TABLE later_t (id INT);'])
    expect(got).toContain('sql_table later_t 2-2')
  })
})

describe('T-SQL temporary tables and the last end', () => {
  // HAND-DERIVED: `#name` and `##name` are SQL Server local and global temporary tables (https://learn.microsoft.com/en-us/sql/t-sql/statements/create-table-transact-sql); counted by hand.
  it('keeps the procedure whole across a CREATE TABLE #temp and invents no table', () => {
    const got = spans([
      'CREATE PROCEDURE dbo.GetTotals', // 1
      'AS', // 2
      'BEGIN', // 3
      '  CREATE TABLE #Totals (id INT);', // 4
      '  INSERT INTO #Totals SELECT 1;', // 5
      '  SELECT * FROM #Totals;', // 6
      '  DROP TABLE ##Global;', // 7
      'END;', // 8
      'GO', // 9
      'CREATE TABLE after1 (id INT);', // 10
    ])
    expect(got).toContain('sql_procedure dbo.GetTotals 1-8')
    expect(got.some((s) => s.startsWith('sql_table INSERT'))).toBe(false)
    expect(got).toContain('sql_table after1 10-10')
  })

  it('still masks a real MySQL hash comment', () => {
    const got = spans([
      '# CREATE TABLE ghost1 (id INT);', // 1
      'CREATE TABLE t (', // 2
      '  a INT, # CREATE TABLE ghost2 (x INT);', // 3
      '  b INT', // 4
      ');', // 5
      'CREATE TABLE u (id INT); # CREATE TABLE ghost3 (x INT);', // 6
    ])
    expect(got.filter((s) => s.includes('ghost'))).toEqual([])
    expect(got).toContain('sql_table t 2-5')
    expect(got).toContain('sql_table u 6-6')
  })

  it('ends a T-SQL procedure at its last end when that end has no semicolon', () => {
    const got = spans([
      'CREATE PROCEDURE dbo.Foo @x INT', // 1
      'AS', // 2
      'BEGIN', // 3
      '  IF @x = 1', // 4
      '  BEGIN', // 5
      '    SELECT 1;', // 6
      '  END;', // 7
      '  SELECT 2;', // 8
      '  SELECT 3;', // 9
      'END', // 10
      'GO', // 11
      'CREATE PROCEDURE dbo.Bar AS SELECT 1;', // 12
      'GO', // 13
    ])
    expect(got).toContain('sql_procedure dbo.Foo 1-10')
    expect(got).toContain('sql_procedure dbo.Bar 12-12')
  })

  it('keeps a procedure that ends in END; as it was', () => {
    const got = spans(['CREATE PROCEDURE dbo.Foo AS', 'BEGIN', '  SELECT 1;', 'END;', 'GO', 'CREATE TABLE t (id INT);'])
    expect(got).toContain('sql_procedure dbo.Foo 1-4')
    expect(got).toContain('sql_table t 6-6')
  })
})
