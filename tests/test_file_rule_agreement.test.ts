/** One rule for what a test file is: isTestFile (util.ts), the SQL filter of buildTopSymbolsSql (baseline.ts) and isTestOnlyPath (answer_router.ts) are run over the same table of paths. Provenance: HAND-DERIVED from the layouts Jest (`__tests__/`), RSpec (`spec/`, `*_spec.rb`), unittest/Django (`tests.py`), Go (`*_test.go`) and pytest (`test_*.py`) use; the four non-test names (latest.ts, contest.py, testing/util.go, src/spec.ts) come from the task brief. `test` is the verdict of isTestFile and the SQL filter, `only` the narrower verdict of isTestOnlyPath, which counts a `_test.` suffix only for Go and Python and a `test_` prefix only for Python so `go_test.ts` stays product code (tests/answer_router_routes.test.ts pins both). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { isTestOnlyPath } from '../src/answer_router.js'
import { buildTopSymbolsSql } from '../src/baseline.js'
import { getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { TEST_PATH_SQL } from '../src/search/symbol_fts.js'
import { projectScopeClause } from '../src/sql_path.js'
import { isTestFile } from '../src/util.js'

interface Row {
  readonly path: string
  readonly test: boolean
  readonly only?: boolean
}

const ROWS: readonly Row[] = [
  { path: 'src/latest.ts', test: false },
  { path: 'src/contest.py', test: false },
  { path: 'src/testing/util.go', test: false },
  { path: 'src/spec.ts', test: false },
  { path: 'src/contests.py', test: false },
  { path: 'src/app.ts', test: false },
  { path: 'tests/a.ts', test: true },
  { path: 'pkg/test/a.ts', test: true },
  { path: 'pkg/tests/a.ts', test: true },
  { path: 'src/__tests__/a.ts', test: true },
  { path: '__tests__/a.ts', test: true },
  { path: 'spec/a.rb', test: true },
  { path: 'pkg/spec/a.rb', test: true },
  { path: 'app/models/user_spec.rb', test: true },
  { path: 'pkg/tests.py', test: true },
  { path: 'tests.py', test: true },
  { path: 'src/a.test.ts', test: true },
  { path: 'src/a.spec.ts', test: true },
  { path: 'pkg/a_test.py', test: true },
  { path: 'test_x.py', test: true },
  { path: 'pkg/test_x.py', test: true },
  { path: 'Other/Tests.PY', test: true },
  { path: 'Lib/SPEC/B.rb', test: true },
  { path: 'App/USER_SPEC.RB', test: true },
  { path: 'lib/__TESTS__/a.ts', test: true },
  { path: 'src/go_test.ts', test: true, only: false },
  { path: 'src/test_runners.ts', test: true, only: false },
  { path: 'src\\__tests__\\a.ts', test: true },
  { path: 'SPEC\\a.rb', test: true },
  { path: 'pkg\\tests.py', test: true },
  { path: 'app\\models\\user_spec.rb', test: true },
  { path: 'src\\latest.ts', test: false },
  { path: 'src\\contest.py', test: false },
  { path: 'src\\testing\\util.go', test: false },
  { path: 'src\\spec.ts', test: false },
]

const CLASS_BODY: Readonly<Record<string, (name: string) => string>> = {
  '.ts': (n) => `export class ${n} {\n  run() {\n    return 1\n  }\n}\n`,
  '.py': (n) => `class ${n}:\n    pass\n`,
  '.rb': (n) => `class ${n}\nend\n`,
}

describe('one rule for what a test file is', () => {
  it('isTestFile gives the table verdict on every path', () => {
    const wrong = ROWS.filter((r) => isTestFile(r.path) !== r.test).map((r) => r.path)
    expect(wrong).toEqual([])
  })

  it('isTestOnlyPath gives the table verdict on every path', () => {
    const wrong = ROWS.filter((r) => isTestOnlyPath(r.path) !== (r.only ?? r.test)).map((r) => r.path)
    expect(wrong).toEqual([])
  })

  it('the exact-name ordering SQL (TEST_PATH_SQL) gives the table verdict on every stored path', () => {
    const rows = ROWS.filter((r) => !r.path.includes('\\'))
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE s (file_path TEXT)')
      const insert = db.prepare('INSERT INTO s (file_path) VALUES (?)')
      for (const r of rows) insert.run(r.path)
      const flagged = new Set((db.prepare(`SELECT file_path FROM s WHERE ${TEST_PATH_SQL}`).all() as Array<{ file_path: string }>).map((r) => r.file_path))
      expect(rows.filter((r) => flagged.has(r.path) !== r.test).map((r) => r.path)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('the top-symbols SQL drops exactly the test files of the table', () => {
    const rows = ROWS.filter((r) => !r.path.includes('\\') && CLASS_BODY[path.extname(r.path).toLowerCase()] !== undefined)
    expect(rows.length).toBeGreaterThan(20)
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-testrule-')))
    {
      const root = path.join(base, 'proj')
      const dbPath = path.join(base, 'x.db')
      const nameOf = new Map<string, string>()
      rows.forEach((r, i) => {
        const cls = `RuleProbe${String.fromCharCode(97 + (i % 26))}${i}Class`
        const body = CLASS_BODY[path.extname(r.path).toLowerCase()]!(cls)
        const file = path.join(root, ...r.path.split('/'))
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, body)
        indexFileSync(file, dbPath)
        nameOf.set(cls, r.path)
      })
      const db = getDb(dbPath)
      const bounds = projectScopeClause('file_path').params(root)
      const kept = new Set((db.prepare(buildTopSymbolsSql(root)).all(...bounds, ...bounds, 500) as Array<{ name: string }>).map((s) => s.name))
      const wrong = rows.filter((r) => {
        const cls = [...nameOf].find(([, p]) => p === r.path)![0]
        return kept.has(cls) === r.test
      }).map((r) => r.path)
      expect(wrong).toEqual([])
    }
  })
})
