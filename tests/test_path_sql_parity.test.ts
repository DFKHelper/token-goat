/** The SQL test-path check that orders an exact-name hit (`TEST_PATH_SQL`) must agree with `isTestFile` on the same stored path, so a test file is last in both the FTS ranking and the `--exclude-tests` filter. Provenance: HAND-DERIVED. Each row's expected verdict follows from the path text and `isTestFile`'s documented rule (a tests/ or test/ directory, `.test.`/`.spec.`, `_test.`, a `test_` file name). Stored paths use forward slashes. */
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { TEST_PATH_SQL } from '../src/search/symbol_fts.js'
import { isTestFile } from '../src/util.js'

const PATHS: ReadonlyArray<readonly [string, boolean]> = [
  ['src/a.ts', false],
  ['tests/x.ts', true],
  ['pkg/test/x.ts', true],
  ['pkg/tests/x.ts', true],
  ['Tests/X.ts', true],
  ['PKG/TEST/X.TS', true],
  ['src/x.test.ts', true],
  ['src/X.SPEC.ts', true],
  ['x.spec.ts', true],
  ['pkg/a_test.go', true],
  ['pkg/A_TEST.go', true],
  ['test_x.py', true],
  ['pkg/test_x.py', true],
  ['pkg/Test_X.py', true],
  ['src/latest.ts', false],
  ['src/contest/x.ts', false],
  ['src/attest.ts', false],
  ['src/testing/x.ts', false],
  ['src/mytest.ts', false],
]

describe('TEST_PATH_SQL agrees with isTestFile', () => {
  it('gives the same verdict on every path of the table, upper case included', () => {
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE s (file_path TEXT)')
      const insert = db.prepare('INSERT INTO s (file_path) VALUES (?)')
      for (const [p] of PATHS) insert.run(p)
      const flagged = new Set(
        (db.prepare(`SELECT file_path FROM s WHERE ${TEST_PATH_SQL}`).all() as Array<{ file_path: string }>).map((r) => r.file_path),
      )
      for (const [p, expected] of PATHS) {
        expect({ path: p, fn: isTestFile(p) }).toEqual({ path: p, fn: expected })
        expect({ path: p, sql: flagged.has(p) }).toEqual({ path: p, sql: expected })
      }
    } finally {
      db.close()
    }
  })
})
