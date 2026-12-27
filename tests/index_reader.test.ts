import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getDb } from '../src/db.js'
import {
  countRefs,
  countSymbols,
  getFileEntry,
  queryRefCounts,
  queryRefs,
  queryRefsByContext,
  querySymbols,
  sanitizeFtsQuery,
  searchSymbolsFts,
} from '../src/index_reader.js'
import { clearModuleCaches } from '../src/reset.js'

const tmpDirs: string[] = []

function tmpDbPath(name = 'index.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-idx-'))
  tmpDirs.push(dir)
  return path.join(dir, name)
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir === undefined) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort; WAL sidecars may briefly linger on Windows
    }
  }
})

describe('index_reader on an empty DB', () => {
  it('querySymbols returns an empty array', () => {
    const db = tmpDbPath()
    expect(querySymbols({}, db)).toEqual([])
    expect(querySymbols({ name: 'anything' }, db)).toEqual([])
  })

  it('queryRefs returns an empty array', () => {
    const db = tmpDbPath()
    expect(queryRefs({ name: 'anything' }, db)).toEqual([])
  })

  it('getFileEntry returns null for an unknown path', () => {
    const db = tmpDbPath()
    expect(getFileEntry('src/missing.ts', db)).toBeNull()
  })

  it('searchSymbolsFts returns an empty array', () => {
    const db = tmpDbPath()
    expect(searchSymbolsFts('anything', 10, db)).toEqual([])
  })
})

describe('index_reader round-trips inserted rows', () => {
  it('querySymbols returns a directly-inserted symbol', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('src/auth.ts', 'login', 'function', 10, 20, 'function login() {}', 'Logs in.')

    const rows = querySymbols({ name: 'login' }, dbPath)
    expect(rows).toHaveLength(1)
    const sym = rows[0]
    expect(sym).toBeDefined()
    expect(sym?.filePath).toBe('src/auth.ts')
    expect(sym?.name).toBe('login')
    expect(sym?.kind).toBe('function')
    expect(sym?.lineStart).toBe(10)
    expect(sym?.lineEnd).toBe(20)
    expect(sym?.body).toBe('function login() {}')
    expect(sym?.docstring).toBe('Logs in.')
  })

  it('filters symbols by file and kind', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    stmt.run('a.ts', 'foo', 'function', 1, 2, '', '')
    stmt.run('a.ts', 'Bar', 'class', 3, 9, '', '')
    stmt.run('b.ts', 'foo', 'function', 1, 2, '', '')

    expect(querySymbols({ filePath: 'a.ts' }, dbPath)).toHaveLength(2)
    expect(querySymbols({ kind: 'class' }, dbPath)).toHaveLength(1)
    expect(querySymbols({ filePath: 'a.ts', kind: 'function' }, dbPath)).toHaveLength(1)
  })

  // Regression coverage: mutation testing (cycle 65) found `limit` was fully unenforced by the whole test suite -- a mutant that hardcoded `LIMIT 999999` in place of the bound `limit` parameter passed every existing test green. Many CLI callers (DIDYOUMEAN_LIMIT, ALL_SYMBOLS_IN_FILE_LIMIT, FIND_SCAN_LIMIT in read_commands.ts/graph_commands.ts) depend on this cap actually truncating the result set.
  it('querySymbols caps results at the requested limit, defaulting to 100', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < 150; i++) {
      stmt.run(`f${i}.ts`, `sym${i}`, 'function', 1, 2, '', '')
    }

    expect(querySymbols({}, dbPath)).toHaveLength(100)
    expect(querySymbols({ limit: 5 }, dbPath)).toHaveLength(5)
    expect(querySymbols({ limit: 150 }, dbPath)).toHaveLength(150)
  })

  it('queryRefs returns inserted references scoped by file', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)',
    )
    stmt.run('a.ts', 'login', 5, 2, 'login()')
    stmt.run('b.ts', 'login', 9, 0, 'await login()')

    expect(queryRefs({ name: 'login' }, dbPath)).toHaveLength(2)
    const scoped = queryRefs({ name: 'login', filePath: 'b.ts' }, dbPath)
    expect(scoped).toHaveLength(1)
    expect(scoped[0]?.line).toBe(9)
    expect(scoped[0]?.context).toBe('await login()')
  })

  it('queryRefs caps results at the requested limit, defaulting to 100', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < 150; i++) {
      stmt.run(`f${i}.ts`, 'login', i + 1, 0, '')
    }

    expect(queryRefs({ name: 'login' }, dbPath)).toHaveLength(100)
    expect(queryRefs({ name: 'login', limit: 5 }, dbPath)).toHaveLength(5)
    expect(queryRefs({ name: 'login', limit: 150 }, dbPath)).toHaveLength(150)
  })

  // Provenance: HAND-DERIVED. Every expected count is the number of rows seeded under the filter; no count is read back from the code under test. countRefs/countSymbols are otherwise only named in tests/read_commands.test.ts, which replaces the whole index_reader module, so the real COUNT SQL (clause included) had no owner.
  it('countRefs counts every matching ref past the query limit and honours the filePath and rootDir filters', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
    for (let i = 0; i < 150; i++) stmt.run(`projA/f${i}.ts`, 'login', i + 1, 0, '')
    stmt.run('projA/f3.ts', 'login', 500, 0, '')
    stmt.run('projB/g.ts', 'login', 1, 0, '')
    stmt.run('projA/f1.ts', 'other', 1, 0, '')

    expect(queryRefs({ name: 'login' }, dbPath)).toHaveLength(100)
    expect(countRefs({ name: 'login' }, dbPath)).toBe(152)
    expect(countRefs({ name: 'login', filePath: 'projA/f3.ts' }, dbPath)).toBe(2)
    expect(countRefs({ name: 'login', rootDir: 'projB' }, dbPath)).toBe(1)
    expect(countRefs({ name: 'login', rootDir: 'projA' }, dbPath)).toBe(151)
    expect(countRefs({ name: 'absent' }, dbPath)).toBe(0)
  })

  // Provenance: HAND-DERIVED. Counts are the rows seeded under each filter (see the countRefs case above for why this has no other real-DB owner).
  it('countSymbols counts every matching symbol past the query limit and honours the name, filePath, kind and rootDir filters', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < 150; i++) stmt.run(`projA/f${i}.ts`, 'many', 'function', 1, 2, '', '')
    stmt.run('projA/f0.ts', 'Shape', 'class', 3, 9, '', '')
    stmt.run('projB/g.ts', 'many', 'function', 1, 2, '', '')
    stmt.run('projB/g.ts', 'Shape', 'class', 3, 9, '', '')

    expect(querySymbols({ name: 'many' }, dbPath)).toHaveLength(100)
    expect(countSymbols({ name: 'many' }, dbPath)).toBe(151)
    expect(countSymbols({ name: 'many', filePath: 'projA/f0.ts' }, dbPath)).toBe(1)
    expect(countSymbols({ kind: 'class' }, dbPath)).toBe(2)
    expect(countSymbols({ name: 'many', rootDir: 'projB' }, dbPath)).toBe(1)
    expect(countSymbols({ rootDir: 'projA' }, dbPath)).toBe(151)
    expect(countSymbols({ name: 'absent' }, dbPath)).toBe(0)
  })

  it('queryRefsByContext caps results at 20', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare(
      'INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < 25; i++) {
      stmt.run('a.ts', `base${i}`, i + 1, 0, 'Impl')
    }

    expect(queryRefsByContext('Impl', 'a.ts', dbPath)).toHaveLength(20)
  })

  // Regression: global.db is a single machine-wide index shared across every project ever indexed (constants.ts). queryRefCounts used to run WHERE name IN (...) with no path scope, so outline/skeleton --stats summed reference counts across every project sharing a symbol name -- a symbol's ref count in project A was inflated by unrelated references to a same-named symbol in project B.
  it('queryRefCounts scoped by rootDir excludes references from a different project root', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
    stmt.run('projA/x.ts', 'shared', 1, 0, '')
    stmt.run('projA/x.ts', 'shared', 2, 0, '')
    stmt.run('projB/y.ts', 'shared', 1, 0, '')
    stmt.run('projB/y.ts', 'shared', 2, 0, '')
    stmt.run('projB/y.ts', 'shared', 3, 0, '')

    const unscoped = queryRefCounts(['shared'], dbPath)
    expect(unscoped.get('shared')).toBe(5) // pre-fix behavior: counts both projects

    const scopedToA = queryRefCounts(['shared'], dbPath, 'projA')
    expect(scopedToA.get('shared')).toBe(2) // only projA's 2 references

    const scopedToB = queryRefCounts(['shared'], dbPath, 'projB')
    expect(scopedToB.get('shared')).toBe(3) // only projB's 3 references
  })

  // Regression: the name list went into one `IN (...)` and SQLite bounds how many parameters a statement may bind, refusing to prepare past it -- `too many SQL variables`, thrown rather than answered short, so `--stats` failed outright instead of returning fewer counts. The fixture is sized past that bound on purpose: every earlier test here passes a handful of names, and a bound is invisible to a fixture smaller than it.
  it('queryRefCounts answers for more names than SQLite will bind in one statement', () => {
    // CAPTURE: 32,766 is what this build of SQLite refuses above, measured by binding an IN list of growing width until it threw. It is a compile-time option, so the code batches under the 999 an older build would set rather than under this number.
    const SQL_VARIABLE_LIMIT = 32_766
    const names = Array.from({ length: SQL_VARIABLE_LIMIT + 100 }, (_, i) => `sym${String(i)}`)
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    const stmt = db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
    // Three names with distinct counts, placed in the first batch, in a later one, and in the tail past the limit -- so a merge that drops a batch or overwrites the map is visible.
    db.transaction(() => {
      for (const [name, times] of [['sym3', 1], ['sym1200', 2], [`sym${String(SQL_VARIABLE_LIMIT + 50)}`, 3]] as const) {
        for (let i = 0; i < times; i++) stmt.run('projA/x.ts', name, i + 1, 0, '')
      }
    })()

    const counts = queryRefCounts(names, dbPath, 'projA')

    expect(counts.get('sym3')).toBe(1)
    expect(counts.get('sym1200')).toBe(2)
    expect(counts.get(`sym${String(SQL_VARIABLE_LIMIT + 50)}`)).toBe(3)
    // Names with no references are absent rather than zero, which is the documented contract.
    expect(counts.size).toBe(3)
  })

  // The batched loop runs inside `db.transaction`, so that a reindex committed by the background worker between two batches cannot leave the map holding counts from either side of it. That wrapping is what makes a caller who already holds a transaction a new risk: an inner `BEGIN` throws, and only the driver's SAVEPOINT nesting keeps it from doing so.
  it('queryRefCounts still answers when its caller already holds a transaction', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)

    // The row is written INSIDE the transaction and never committed before the read. A connection other than this one cannot see it, so a pass here means `queryRefCounts` really did run on the caller's own open transaction rather than on a second connection that happened to find the same committed data.
    const counts = db.transaction(() => {
      db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)').run('projA/x.ts', 'nested', 1, 0, '')
      return queryRefCounts(['nested'], dbPath, 'projA')
    })()

    expect(counts.get('nested'), 'the count came back without the uncommitted row, so this ran on a different connection and proves nothing about nesting').toBe(1)
  })

  it('getFileEntry returns an inserted file row', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare(
      'INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)',
    ).run('src/main.ts', 'deadbeef', 1234.5, 'typescript', 9999)

    const entry = getFileEntry('src/main.ts', dbPath)
    expect(entry).not.toBeNull()
    expect(entry?.sha).toBe('deadbeef')
    expect(entry?.mtime).toBe(1234.5)
    expect(entry?.language).toBe('typescript')
    expect(entry?.indexedAt).toBe(9999)
  })

  it('searchSymbolsFts finds an inserted symbol by name token', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('src/auth.ts', 'authenticate', 'function', 1, 5, 'body', 'docs')

    const hits = searchSymbolsFts('authenticate', 10, dbPath)
    // When the FTS5 mirror exists (the SQLite build Node bundles ships FTS5, so it does here) the search MUST return the symbol. Gating only on `hits.length > 0` made this test pass vacuously while a broken MATCH clause left `semantic` permanently empty — assert against the real table presence instead.
    const ftsExists =
      (
        db
          .prepare(
            "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts'",
          )
          .get() as { c: number }
      ).c > 0
    if (ftsExists) {
      expect(hits.length).toBe(1)
      expect(hits[0]?.name).toBe('authenticate')
    } else {
      expect(hits).toEqual([])
    }
  })

  it('searchSymbolsFts matches a natural-language query containing FTS5 operator chars', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('src/parse.ts', 'parseNote', 'function', 1, 9, '// TODO: fix the error: parse note (later)', 'docs')

    const ftsExists =
      (
        db
          .prepare(
            "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts'",
          )
          .get() as { c: number }
      ).c > 0
    if (!ftsExists) return // FTS5 unavailable — sibling test covers the no-op path

    // Pre-fix: the raw query `error: parse` parses as an FTS5 column filter (`error:`), throwing "no such column: error" → caught → []. A query with a paren (`note (later)`) throws a syntax error the same way. Both must now resolve to the inserted row.
    const colon = searchSymbolsFts('error: parse', 10, dbPath)
    expect(colon.map((s) => s.name)).toContain('parseNote')

    const paren = searchSymbolsFts('note (later)', 10, dbPath)
    expect(paren.map((s) => s.name)).toContain('parseNote')

    // Control: a plain query still works (no regression).
    const plain = searchSymbolsFts('parseNote', 10, dbPath)
    expect(plain.map((s) => s.name)).toContain('parseNote')
  })

  it('sanitizeFtsQuery doubles an embedded literal double-quote instead of leaving it unescaped (mutation-testing gap: an unescaped quote breaks the FTS5 string-literal boundary)', () => {
    // A bare `"` inside a term must become `""` (FTS5's own escape for a literal quote within a quoted string), not pass through as-is -- an unescaped quote prematurely closes the FTS5 string literal this function wraps every term in, corrupting the query syntax.
    expect(sanitizeFtsQuery('say "hi"')).toBe('"say" """hi"""')
  })

  it('searchSymbolsFts still finds a match when the query contains a literal double-quote character', () => {
    const dbPath = tmpDbPath()
    const db = getDb(dbPath)
    db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('src/quote.ts', 'quotedNote', 'function', 1, 9, '// a "quoted" note', 'docs')

    const ftsExists =
      (
        db
          .prepare(
            "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts'",
          )
          .get() as { c: number }
      ).c > 0
    if (!ftsExists) return // FTS5 unavailable — sibling test covers the no-op path

    // End-to-end confirmation that sanitizeFtsQuery's escaping keeps a query with an embedded quote resolving through the real FTS5 pipeline (the direct unit test above on sanitizeFtsQuery itself is what actually traps a regression in the escaping logic).
    const hits = searchSymbolsFts('quoted "note"', 10, dbPath)
    expect(hits.map((s) => s.name)).toContain('quotedNote')
  })

  describe('case-insensitive filesystem path matching', () => {
    const prev = process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
    afterEach(() => {
      if (prev === undefined) delete process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
      else process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = prev
    })

    it('querySymbols matches a stored path queried with different casing (case-insensitive FS)', () => {
      process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '1'
      const dbPath = tmpDbPath()
      const db = getDb(dbPath)
      db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('c:/proj/src/worker.ts', 'foo', 'function', 1, 2, 'function foo(){}', '')
      expect(querySymbols({ name: 'foo', filePath: 'c:/proj/src/Worker.ts' }, dbPath)).toHaveLength(1)
    })

    it('getFileEntry matches a stored path queried with different casing (case-insensitive FS)', () => {
      process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '1'
      const dbPath = tmpDbPath()
      const db = getDb(dbPath)
      db.prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)')
        .run('c:/proj/src/worker.ts', 'abc', 123, 'typescript', 456)
      expect(getFileEntry('c:/proj/src/Worker.ts', dbPath)).toMatchObject({ filePath: 'c:/proj/src/worker.ts', sha: 'abc' })
    })

    it('control: case-sensitive FS still distinguishes casing', () => {
      process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '0'
      const dbPath = tmpDbPath()
      const db = getDb(dbPath)
      db.prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('src/worker.ts', 'foo', 'function', 1, 2, 'function foo(){}', '')
      expect(querySymbols({ name: 'foo', filePath: 'src/Worker.ts' }, dbPath)).toHaveLength(0)
    })

    it('queryRefs matches a stored path queried with different casing (case-insensitive FS)', () => {
      process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '1'
      const dbPath = tmpDbPath()
      const db = getDb(dbPath)
      db.prepare('INSERT INTO refs (file_path, name, line, col, context) VALUES (?, ?, ?, ?, ?)')
        .run('c:/proj/src/worker.ts', 'foo', 10, 5, 'foo()')
      expect(queryRefs({ name: 'foo', filePath: 'c:/proj/src/Worker.ts' }, dbPath)).toHaveLength(1)
    })
  })
})
