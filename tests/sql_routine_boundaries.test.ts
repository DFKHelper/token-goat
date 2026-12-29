/** SQL: a MySQL or T-SQL routine runs to its delimiter, GO or slash line, not to an inner block end or to a temporary table or index it creates; a nested array literal is no quoted name. */
import { describe, expect, it } from 'vitest'

import { extractSql } from '../src/languages/sql_idx.js'

function spans(lines: string[]): string[] {
  return extractSql(lines.join('\n'), 'x.sql').map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

// HAND-DERIVED: line numbers counted by hand; DELIMITER is the mysql client command (https://dev.mysql.com/doc/refman/8.4/en/mysql-commands.html) and GO the sqlcmd batch separator.
describe('a routine ends at its own terminator, not at an inner END', () => {
  it('MySQL: an inner BEGIN..END; block followed by more code', () => {
    const got = spans([
      'DELIMITER $$', // 1
      'CREATE PROCEDURE transfer(IN a INT)', // 2
      'BEGIN', // 3
      '  DECLARE EXIT HANDLER FOR SQLEXCEPTION', // 4
      '  BEGIN', // 5
      '    ROLLBACK;', // 6
      '  END;', // 7
      '  START TRANSACTION;', // 8
      '  UPDATE accounts SET bal = 0 WHERE id = a;', // 9
      '  COMMIT;', // 10
      'END$$', // 11
      '', // 12
      'CREATE PROCEDURE second(IN a INT)', // 13
      'BEGIN', // 14
      '  SELECT a;', // 15
      'END$$', // 16
      'DELIMITER ;', // 17
    ])
    expect(got).toContain('sql_procedure transfer 2-11')
    expect(got).toContain('sql_procedure second 13-16')
  })

  it('MySQL: a delimiter without a dollar sign ends it too', () => {
    const got = spans([
      'DELIMITER //', // 1
      'CREATE PROCEDURE p()', // 2
      'BEGIN', // 3
      '  IF 1 = 1 THEN', // 4
      '  BEGIN', // 5
      '    SELECT 1;', // 6
      '  END;', // 7
      '  END IF;', // 8
      '  SELECT 2;', // 9
      'END //', // 10
      'DELIMITER ;', // 11
    ])
    expect(got).toContain('sql_procedure p 2-10')
  })

  it('T-SQL: a routine that creates a temp table and an index runs to GO', () => {
    const got = spans([
      'CREATE PROCEDURE dbo.r AS', // 1
      'BEGIN', // 2
      '  CREATE TABLE #t (id int);', // 3
      '  CREATE INDEX ix ON #t(id);', // 4
      '  SELECT * FROM #t;', // 5
      'END', // 6
      'GO', // 7
      'CREATE TABLE after1 (id int);', // 8
    ])
    expect(got).toContain('sql_procedure dbo.r 1-6')
    expect(got).toContain('sql_table after1 8-8')
  })

  it('MySQL: a routine that creates a temporary table and an index runs to its delimiter', () => {
    const got = spans([
      'DELIMITER $$', // 1
      'CREATE PROCEDURE report(IN d DATE)', // 2
      'BEGIN', // 3
      '  DROP TEMPORARY TABLE IF EXISTS tmp_orders;', // 4
      '  CREATE TEMPORARY TABLE tmp_orders AS', // 5
      '    SELECT * FROM orders WHERE order_date = d;', // 6
      '  CREATE INDEX ix_tmp ON tmp_orders (id);', // 7
      '  SELECT * FROM tmp_orders;', // 8
      'END$$', // 9
      'DELIMITER ;', // 10
      'CREATE TABLE after1 (id INT);', // 11
    ])
    expect(got).toContain('sql_procedure report 2-9')
    expect(got).toContain('sql_table after1 11-11')
  })

  it('keeps a T-SQL batch whose last END sits before GO', () => {
    const got = spans([
      'CREATE PROCEDURE dbo.p AS', // 1
      'BEGIN', // 2
      '  IF 1 = 1', // 3
      '  BEGIN', // 4
      '    SELECT 1;', // 5
      '  END;', // 6
      '  SELECT 2;', // 7
      'END', // 8
      'GO', // 9
      'CREATE PROCEDURE dbo.q AS', // 10
      'BEGIN', // 11
      '  SELECT 3;', // 12
      'END', // 13
      'GO', // 14
    ])
    expect(got).toContain('sql_procedure dbo.p 1-8')
    expect(got).toContain('sql_procedure dbo.q 10-13')
  })

  it('keeps two routines with no delimiter between them, the temp table between them its own statement', () => {
    const got = spans([
      'CREATE PROCEDURE a() AS', // 1
      'BEGIN', // 2
      '  SELECT 1;', // 3
      'END;', // 4
      'CREATE TEMPORARY TABLE mid (id int);', // 5
      'CREATE PROCEDURE b() AS', // 6
      'BEGIN', // 7
      '  SELECT 2;', // 8
      'END;', // 9
    ])
    expect(got).toContain('sql_procedure a 1-4')
    expect(got).toContain('sql_table mid 5-5')
    expect(got).toContain('sql_procedure b 6-9')
  })

  it('keeps an Oracle package body ended by its slash line', () => {
    const got = spans([
      'CREATE OR REPLACE PACKAGE BODY pkg AS', // 1
      '  PROCEDURE one IS', // 2
      '  BEGIN', // 3
      '    NULL;', // 4
      '  END one;', // 5
      '  PROCEDURE two IS', // 6
      '  BEGIN', // 7
      '    NULL;', // 8
      '  END two;', // 9
      'END pkg;', // 10
      '/', // 11
      'CREATE TABLE after1 (id INT);', // 12
    ])
    expect(got).toContain('sql_package_body pkg 1-10')
    expect(got).toContain('sql_procedure one 2-5')
    expect(got).toContain('sql_procedure two 6-9')
  })

  it('Oracle: a loose block after the slash line is not part of the routine', () => {
    const got = spans([
      'CREATE OR REPLACE PROCEDURE hello IS', // 1
      'BEGIN', // 2
      '  NULL;', // 3
      'END;', // 4
      '/', // 5
      'BEGIN', // 6
      '  hello;', // 7
      'END;', // 8
      '/', // 9
    ])
    expect(got).toEqual(['sql_procedure hello 1-4'])
  })

  it('keeps a PostgreSQL function in dollar quotes', () => {
    const got = spans([
      'CREATE FUNCTION f() RETURNS int AS $$', // 1
      'BEGIN', // 2
      '  BEGIN', // 3
      '    NULL;', // 4
      '  END;', // 5
      '  RETURN 1;', // 6
      'END;', // 7
      '$$ LANGUAGE plpgsql;', // 8
      'CREATE INDEX ix_after ON t (c);', // 9
    ])
    expect(got).toContain('sql_function f 1-8')
    expect(got).toContain('sql_index ix_after 9-9')
  })
})

describe('a nested array literal is no quoted name', () => {
  it('lists no table out of a comment that follows ARRAY[[..],[..]]', () => {
    const got = spans([
      'CREATE TABLE a (id int, v int[][] DEFAULT ARRAY[[1,2],[3,4]]);', // 1
      '-- CREATE TABLE ghost (id int);', // 2
      'CREATE TABLE b (id int, w int[]);', // 3
    ])
    expect(got.filter((s) => s.includes('ghost'))).toEqual([])
    expect(got).toContain('sql_table a 1-1')
    expect(got).toContain('sql_table b 3-3')
  })

  it('still reads a T-SQL name in square brackets, an escaped bracket and an apostrophe included', () => {
    const got = spans([
      "CREATE TABLE [user's] (id int);", // 1
      'CREATE TABLE [we]]ird] (id int);', // 2
      'CREATE TABLE after1 (id int);', // 3
    ])
    expect(got).toContain("sql_table user's 1-1")
    expect(got).toContain('sql_table we]ird 2-2')
    expect(got).toContain('sql_table after1 3-3')
  })
})
