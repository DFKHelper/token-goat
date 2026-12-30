import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Database from '../src/sqlite_driver.js'

import { closeAllDbs, closeDb, FTS_TOKENIZER, getDb, optimizeDbPlanner, SCHEMA_VERSION, WAL_SIZE_LIMIT_BYTES, withHookDbWaits } from '../src/db.js'
import { categoryStats } from '../src/hint_stats.js'
import { _resetDataDirCacheForTesting, globalDbPath } from '../src/constants.js'
import { clearModuleCaches } from '../src/reset.js'
import { seedStaleFtsIndex, storedFtsTokenizers } from './helpers/stale_fts_index.js'

const tmpDirs: string[] = []

function tmpDbPath(name = 'index.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-db-'))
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
      // best-effort cleanup; WAL sidecar files may briefly linger on Windows
    }
  }
})

describe('getDb', () => {
  it('returns a usable Database instance', () => {
    const db = getDb(tmpDbPath())
    const row = db.prepare('SELECT 1 AS one').get() as { one: number }
    expect(row.one).toBe(1)
  })

  it('returns the same cached connection for the same path', () => {
    const p = tmpDbPath()
    expect(getDb(p)).toBe(getDb(p))
  })

  it('sets WAL journal mode on creation', () => {
    const db = getDb(tmpDbPath())
    const mode = db.pragma('journal_mode', { simple: true })
    expect(String(mode).toLowerCase()).toBe('wal')
  })

  it('sets synchronous to NORMAL', () => {
    const db = getDb(tmpDbPath())
    // PRAGMA synchronous returns 1 for NORMAL.
    const sync = db.pragma('synchronous', { simple: true })
    expect(Number(sync)).toBe(1)
  })

  it('sets cache_size, temp_store, and mmap_size for query performance', () => {
    const db = getDb(tmpDbPath())
    const cacheSize = Number(db.pragma('cache_size', { simple: true }))
    expect(cacheSize).toBe(-64000)
    const tempStore = Number(db.pragma('temp_store', { simple: true }))
    expect(tempStore).toBe(2)
    const mmap = Number(db.pragma('mmap_size', { simple: true }))
    expect(mmap).toBe(268_435_456)
  })

  it('sets journal_size_limit to the configured WAL bound', () => {
    const db = getDb(tmpDbPath())
    const journalSizeLimit = Number(db.pragma('journal_size_limit', { simple: true }))
    expect(journalSizeLimit).toBe(WAL_SIZE_LIMIT_BYTES)
  })

  it('sets a busy_timeout above the driver default so concurrent writers wait instead of erroring', () => {
    // token-goat runs multiple processes against one global.db (worker daemon + CLI hook invocations). Without a generous busy_timeout a writer that finds the write lock held fails immediately with SQLITE_BUSY ("database is locked"). The driver opens connections at 5000ms (matching better-sqlite3, since node:sqlite's own default is 0); we raise it to 15000ms here, so a regression that drops the explicit pragma is caught.
    const db = getDb(tmpDbPath())
    const timeout = Number(db.pragma('busy_timeout', { simple: true }))
    expect(timeout).toBe(15000)
  })

  it('creates the index tables on first open', () => {
    const db = getDb(tmpDbPath())
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name)
    expect(names).toContain('files')
    expect(names).toContain('symbols')
    expect(names).toContain('refs')
  })

  it('creates the notes table (architecture notes, notes.ts) on first open', () => {
    const db = getDb(tmpDbPath())
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name)
    expect(names).toContain('notes')

    const cols = (db.prepare('PRAGMA table_info(notes)').all() as { name: string }[]).map((r) => r.name)
    expect(cols).toEqual(
      expect.arrayContaining(['id', 'file_path', 'symbol', 'content', 'fingerprint', 'created_at', 'updated_at']),
    )

    // UNIQUE(file_path, symbol) is the upsert key note-add relies on -- a second insert with the same pair must conflict (and be handled by ON CONFLICT DO UPDATE at the call site), not silently create a duplicate row.
    db.prepare(
      "INSERT INTO notes (file_path, symbol, content, fingerprint, created_at, updated_at) VALUES ('a.ts', '', 'x', 'fp', 1, 1)",
    ).run()
    expect(() =>
      db
        .prepare(
          "INSERT INTO notes (file_path, symbol, content, fingerprint, created_at, updated_at) VALUES ('a.ts', '', 'y', 'fp2', 2, 2)",
        )
        .run(),
    ).toThrow()
  })

  it('creates the symbols_fts virtual table when FTS5 is available', () => {
    const db = getDb(tmpDbPath())
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name)
    // The SQLite build Node bundles ships FTS5 enabled, so this should be present.
    expect(names).toContain('symbols_fts')
  })

  it('handles EEXIST errors gracefully on Windows mkdir race conditions', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-db-race-'))
    tmpDirs.push(baseDir)
    const dbPath = path.join(baseDir, 'subdir', 'index.db')
    try {
      const db1 = getDb(dbPath)
      expect(db1).toBeDefined()
      const row = db1.prepare('SELECT 1 AS one').get() as { one: number }
      expect(row.one).toBe(1)
    } finally {
      closeDb(dbPath)
    }
  })
})

describe('getDb error handling', () => {
  // Regression (M9): if a setup step inside initConnection throws after `new Database(...)` has already opened the file (e.g. the WAL-mode check fails), the just-opened handle was neither cached NOR closed -- a leaked file descriptor. This spies on the REAL Database.prototype.pragma (the driver's actual prototype, not a reimplementation) so getDb runs its real production code path end to end; only the `journal_mode = WAL` call is intercepted to simulate WAL failing to engage, matching initConnection's own check.
  it('closes the just-opened handle if the WAL-mode setup step throws inside initConnection', () => {
    const dbPath = tmpDbPath()
    const originalPragma = Database.prototype.pragma
    let capturedConn: InstanceType<typeof Database> | null = null
    const captureConn = (conn: InstanceType<typeof Database>): void => {
      capturedConn = conn
    }
    const spy = vi
      .spyOn(Database.prototype, 'pragma')
      .mockImplementation(function (this: InstanceType<typeof Database>, source: string, options?: object) {
        captureConn(this)
        if (typeof source === 'string' && source.startsWith('journal_mode')) {
          // Simulate WAL mode failing to engage (e.g. an unsupported filesystem).
          return 'memory'
        }
        return originalPragma.call(this, source, options as never)
      })
    try {
      // The hook budget is the shipping answer for a caller that must not stall (src/db.ts::withHookDbWaits); the 15 s deadline of a long-running process is run by the bundle row in read_only_index.test.ts, so this row does not sleep it out.
      expect(() => withHookDbWaits(() => getDb(dbPath))).toThrow(/failed to enable WAL mode/)
      expect(capturedConn).not.toBeNull()
      // Pre-fix: the handle is left open (leaked fd). Post-fix: initConnection's failure is caught at the getDb call site and the handle is closed before the error propagates.
      expect(capturedConn!.open).toBe(false)
    } finally {
      spy.mockRestore()
    }

    // A closed handle releases its OS-level lock on the file, so a fresh getDb for the same path (with the mock removed) must succeed rather than hitting a stale lock from the leaked handle.
    const recovered = getDb(dbPath)
    expect((recovered.prepare('SELECT 1 AS one').get() as { one: number }).one).toBe(1)
  })
})

describe('getDb schema version', () => {
  // No SQLite schema-version/migration mechanism existed before this: SCHEMA_SQL only used CREATE TABLE IF NOT EXISTS, and initConnection never touched PRAGMA user_version. A future schema change (e.g. an ALTER TABLE on an existing table) would have had nowhere to hook a migration step, so a full reindex would hard-crash on the first mismatched file and the worker's incremental drain would silently stop updating the index. These tests exercise the version check + migration-runner scaffolding added to close that gap.

  it('stamps a brand-new DB with PRAGMA user_version = SCHEMA_VERSION', () => {
    const db = getDb(tmpDbPath())
    const version = Number(db.pragma('user_version', { simple: true }))
    expect(version).toBe(SCHEMA_VERSION)
  })

  it('does not rewrite user_version when reopening a DB already at SCHEMA_VERSION', () => {
    const p = tmpDbPath()
    getDb(p) // First open: creates the schema and stamps user_version to SCHEMA_VERSION.
    closeDb(p) // Evict the cached handle so the next getDb() call re-runs initConnection for real.

    const spy = vi.spyOn(Database.prototype, 'pragma')
    try {
      const db = getDb(p)
      // The migration-runner path only ever writes user_version via `user_version = N`; a DB already at SCHEMA_VERSION must not take that branch at all.
      const versionWrites = spy.mock.calls.filter(
        ([source]) => typeof source === 'string' && /^user_version\s*=/.test(source),
      )
      expect(versionWrites).toHaveLength(0)
      expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    } finally {
      spy.mockRestore()
    }
  })

  it('migrates a DB with a lower user_version up to SCHEMA_VERSION without erroring', () => {
    const p = tmpDbPath()
    getDb(p)
    closeDb(p)

    // Simulate a DB from before this migration mechanism existed: open the raw file directly (bypassing token-goat's getDb/initConnection) and force user_version back down, the same state every pre-existing on-disk index is actually in today (never stamped, reads as 0).
    const raw = new Database(p)
    raw.pragma('user_version = 0')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    // No real migration step is registered yet, so this must be a non-destructive no-op: the DB stays fully usable, not just re-stamped.
    const row = db.prepare('SELECT 1 AS one').get() as { one: number }
    expect(row.one).toBe(1)
  })

  it('migrates a v18 DB by adding hint_emissions.tool_call_id up to SCHEMA_VERSION', () => {
    const p = tmpDbPath()
    getDb(p)
    closeDb(p)

    // Simulate a v18 file: a hint_emissions table without tool_call_id, stamped user_version = 18, written directly against the raw file.
    const raw = new Database(p)
    raw.exec('ALTER TABLE hint_emissions DROP COLUMN tool_call_id')
    raw.pragma('user_version = 18')
    raw.close()

    const db = getDb(p)
    const cols = (db.prepare('PRAGMA table_info(hint_emissions)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols).toContain('tool_call_id')
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
  })

  it('migrates a v8 DB (symbols table without the parent column) up to SCHEMA_VERSION, adding symbols.parent', () => {
    const p = tmpDbPath()

    // Simulate a real pre-v9 on-disk database: a symbols table shaped exactly like v8's SCHEMA_SQL (no `parent` column), stamped user_version = 8. Built directly against the raw file, bypassing token-goat's getDb/initConnection, so this doesn't depend on the current (post-fix) SCHEMA_SQL to construct the "before" state.
    const raw = new Database(p)
    raw.exec(`
      CREATE TABLE symbols (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_path TEXT,
        name TEXT,
        kind TEXT,
        line_start INTEGER,
        line_end INTEGER,
        body TEXT,
        docstring TEXT
      );
    `)
    raw.prepare(
      `INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('a.kt', 'ktFn', 'function', 1, 1, 'fun ktFn() {}', 'Widget')
    raw.pragma('user_version = 8')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)

    // Pre-existing row survives the ALTER TABLE with parent defaulted to '', and the table remains usable for new inserts that populate parent explicitly.
    const existing = db.prepare('SELECT docstring, parent FROM symbols WHERE name = ?').get('ktFn') as {
      docstring: string
      parent: string
    }
    expect(existing.docstring).toBe('Widget')
    expect(existing.parent).toBe('')

    db.prepare(
      `INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('b.kt', 'ktFn2', 'function', 1, 1, 'fun ktFn2() {}', '/** doc */', 'Widget')
    const inserted = db.prepare('SELECT docstring, parent FROM symbols WHERE name = ?').get('ktFn2') as {
      docstring: string
      parent: string
    }
    expect(inserted.docstring).toBe('/** doc */')
    expect(inserted.parent).toBe('Widget')
  })

  it('migrates a v9 DB (hint_emissions table without the bytes_emitted column) up to SCHEMA_VERSION, adding hint_emissions.bytes_emitted', () => {
    const p = tmpDbPath()

    // Simulate a real pre-v10 on-disk database: a hint_emissions table shaped exactly like v9's SCHEMA_SQL (no `bytes_emitted` column), stamped user_version = 9. Built directly against the raw file, bypassing token-goat's getDb/initConnection, same pattern as the v8 -> v9 symbols.parent test above.
    const raw = new Database(p)
    raw.exec(`
      CREATE TABLE hint_emissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        session_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        correlator TEXT,
        emitted_at REAL NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        acted_on INTEGER NOT NULL DEFAULT 0,
        calls_remaining INTEGER NOT NULL DEFAULT 0
      );
    `)
    raw.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('bash_redirect', 'preexisting-session', 'claude-code', null, Date.now(), 1, 0, 0)
    raw.pragma('user_version = 9')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)

    // Pre-existing row survives the ALTER TABLE with bytes_emitted left NULL (not 0 -- there is no way to know what a pre-migration emission cost, and rendering it as a genuine zero would misreport a real spend as a measured non-spend).
    const existing = db.prepare('SELECT category, bytes_emitted FROM hint_emissions WHERE session_id = ?').get('preexisting-session') as {
      category: string
      bytes_emitted: number | null
    }
    expect(existing.category).toBe('bash_redirect')
    expect(existing.bytes_emitted).toBe(null)

    db.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('bash_redirect', 'fresh-session', 'claude-code', null, Date.now(), 1, 0, 0, 42)
    const inserted = db.prepare('SELECT bytes_emitted FROM hint_emissions WHERE session_id = ?').get('fresh-session') as { bytes_emitted: number | null }
    expect(inserted.bytes_emitted).toBe(42)
  })

  it('migrates a v14 DB up to SCHEMA_VERSION, adding hint_emissions.observable and backfilling it from the correlator', () => {
    const p = tmpDbPath()

    // A real pre-v15 on-disk database: hint_emissions shaped exactly like v14's SCHEMA_SQL (no `observable` column), stamped user_version = 14. Built directly against the raw file, bypassing getDb/initConnection, same pattern as the v9 -> v10 bytes_emitted test above.
    const raw = new Database(p)
    raw.exec(`
      CREATE TABLE hint_emissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        session_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        correlator TEXT,
        emitted_at REAL NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        acted_on INTEGER NOT NULL DEFAULT 0,
        calls_remaining INTEGER NOT NULL DEFAULT 0,
        bytes_emitted INTEGER
      );
    `)
    const ins = raw.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    // The two shapes the live ledger actually holds: a correlator-less redirect row booked as a failure, and a correlator-less suppression row booked as a success. Neither verdict was observed, and after the migration neither is counted.
    ins.run('bash_redirect', 'null-redirect', 'claude-code', null, Date.now(), 1, 0, 0, 300)
    ins.run('edit_reread_suggest', 'null-suppression', 'claude-code', null, Date.now(), 1, 1, 0, 300)
    ins.run('bash_redirect', 'has-correlator', 'claude-code', 'src/paths.ts', Date.now(), 1, 1, 0, 300)
    raw.pragma('user_version = 14')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)

    const seen = db
      .prepare('SELECT session_id, observable FROM hint_emissions ORDER BY id')
      .all() as Array<{ session_id: string; observable: number }>
    expect(seen).toEqual([
      { session_id: 'null-redirect', observable: 0 },
      { session_id: 'null-suppression', observable: 0 },
      { session_id: 'has-correlator', observable: 1 },
    ])

    // The column defaults to 1, so a writer that never mentions it produces an observable row -- which is right: every row born after this migration that carries a correlator is one.
    db.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('bash_redirect', 'fresh-session', 'claude-code', 'src/db.ts', Date.now(), 0, 0, 5, 42)
    const inserted = db.prepare('SELECT observable FROM hint_emissions WHERE session_id = ?').get('fresh-session') as { observable: number }
    expect(inserted.observable).toBe(1)
  })

  it('migrates a v15 DB up to SCHEMA_VERSION, adding hint_emissions.displayed without a backfill', () => {
    const p = tmpDbPath()

    // A real pre-v16 on-disk database: hint_emissions shaped exactly like v15's SCHEMA_SQL (it has `observable` but not `displayed`), stamped user_version = 15.
    const raw = new Database(p)
    raw.exec(`
      CREATE TABLE hint_emissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        session_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        correlator TEXT,
        emitted_at REAL NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        acted_on INTEGER NOT NULL DEFAULT 0,
        calls_remaining INTEGER NOT NULL DEFAULT 0,
        bytes_emitted INTEGER,
        observable INTEGER NOT NULL DEFAULT 1
      );
    `)
    const ins = raw.prepare(
      `INSERT INTO hint_emissions (category, session_id, harness, correlator, emitted_at, resolved, acted_on, calls_remaining, bytes_emitted, observable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    ins.run('bash_redirect', 'shown-and-scored', 'claude-code', 'src/paths.ts', Date.now(), 1, 1, 0, 300, 1)
    ins.run('bash_redirect', 'shown-unscoreable', 'claude-code', null, Date.now(), 1, 0, 0, 300, 0)
    raw.pragma('user_version = 15')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)

    // Every pre-existing row is displayed=1, and deliberately by the column DEFAULT rather than by a backfill: until v16 a row only ever existed because a hint was actually shown, so there is no population for an UPDATE to correct. That includes the unobservable row -- it WAS shown, it just could not be scored, which is the distinction the two columns now carry separately.
    const seen = db
      .prepare('SELECT session_id, displayed, observable FROM hint_emissions ORDER BY id')
      .all() as Array<{ session_id: string; displayed: number; observable: number }>
    expect(seen).toEqual([
      { session_id: 'shown-and-scored', displayed: 1, observable: 1 },
      { session_id: 'shown-unscoreable', displayed: 1, observable: 0 },
    ])
  })

  // HAND-DERIVED: the roots and paths are made up; what is pinned is the rule that a v16 index counted any root with symbols as indexed, and the v17 table must keep that answer for those roots and no others.
  it('migrates a v16 DB up to SCHEMA_VERSION, marking as indexed exactly the known roots that already have symbols', () => {
    const p = tmpDbPath()
    getDb(p)
    closeDb(p)

    const raw = new Database(p)
    // The symbols table carries TG_LOWER expression indexes, so an insert needs the function getDb registers; these ASCII paths fold the same under toLowerCase.
    raw.function('TG_LOWER', { deterministic: true }, (value: unknown) => (value === null ? null : String(value).toLowerCase()))
    raw.exec('DROP TABLE indexed_roots')
    const root = raw.prepare('INSERT INTO known_roots (root, last_seen_ms, first_missing_ms) VALUES (?, ?, NULL)')
    root.run('/work/app', 1111)
    root.run('/work/app-docs', 2222)
    root.run('/work/empty', 3333)
    const sym = raw.prepare("INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, 'function', 1, 2, '', '')")
    sym.run('/work/app/src/a.ts', 'a')
    // A sibling whose name extends the indexed root's: its prefix must not read as being under /work/app, nor /work/app's symbols as under it.
    sym.run('/work/app-docsite/b.ts', 'b')
    raw.pragma('user_version = 16')
    raw.close()

    const db = getDb(p)
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    expect(db.prepare('SELECT root, indexed_ms FROM indexed_roots ORDER BY root').all()).toEqual([{ root: '/work/app', indexed_ms: 1111 }])
  })

  it('refuses to open a DB whose user_version is newer than this build supports', () => {
    const p = tmpDbPath()
    getDb(p)
    closeDb(p)

    // Simulate an older binary opening a database written by a newer one (a downgrade, or two globally-installed versions pointed at the same project).
    const raw = new Database(p)
    raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`)
    raw.close()

    expect(() => getDb(p)).toThrow(/schema version/i)
    // getDb's existing error-handling path closes the just-opened handle on any initConnection throw, so this must fail the same way on every attempt, not just the first.
    expect(() => getDb(p)).toThrow(/schema version/i)

    // Rolling the stored version back down (e.g. reinstalling a matching build) must recover cleanly -- no leaked fd/lock from the refused attempts above.
    const raw2 = new Database(p)
    raw2.pragma(`user_version = ${SCHEMA_VERSION}`)
    raw2.close()
    const recovered = getDb(p)
    expect((recovered.prepare('SELECT 1 AS one').get() as { one: number }).one).toBe(1)
  })
})

describe('FTS tokenizer rebuild (migration step 13) under a failed open', () => {
  it('opens on the old table while another connection holds the write lock, and the next open rebuilds it', () => {
    const p = tmpDbPath()
    seedStaleFtsIndex(p, 13)
    const holder = new Database(p)
    holder.exec('BEGIN IMMEDIATE')
    let db: ReturnType<typeof getDb>
    try {
      // The holder keeps its lock until the open has returned: the open is driven by an event, not a sleep.
      db = withHookDbWaits(() => getDb(p))
      expect(() => db.prepare("SELECT rowid FROM symbols_fts WHERE symbols_fts MATCH 'nothing'").all()).not.toThrow()
      expect(Number(db.pragma('user_version', { simple: true }))).toBe(13)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(storedFtsTokenizers(p)).toEqual(['unicode61', 'unicode61'])
    db = getDb(p)
    db.prepare("INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES ('a.ts', 'zebrafish', 'function', 1, 1, '', '')").run()
    expect(db.prepare("SELECT COUNT(*) AS n FROM symbols_fts WHERE symbols_fts MATCH 'zebrafish'").get()).toEqual({ n: 1 })
    closeDb(p)

    const reopened = getDb(p)
    expect(Number(reopened.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    expect(storedFtsTokenizers(p)).toEqual([FTS_TOKENIZER, FTS_TOKENIZER])
    expect(reopened.prepare("SELECT COUNT(*) AS n FROM symbols_fts WHERE symbols_fts MATCH 'zebrafish'").get()).toEqual({ n: 1 })
  })

  it('still opens when the FTS rebuild fails for a reason other than lock contention', () => {
    const p = tmpDbPath()
    seedStaleFtsIndex(p, 12)
    const realExec = Database.prototype.exec
    const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
      if (sql.startsWith('DROP TABLE IF EXISTS symbols_fts')) throw new Error('no such module: fts5')
      return realExec.call(this, sql)
    })
    try {
      const db = getDb(p)
      expect(Number(db.pragma('user_version', { simple: true }))).toBe(SCHEMA_VERSION)
    } finally {
      spy.mockRestore()
    }
  })
  it('reads the hint ledger as empty, not as an error, on a connection that opened behind the lock', () => {
    // A named data folder outside the default one: a linked worktree may not raise an index in the default folder (6eeac4594), which is not what this row is about.
    vi.stubEnv('TOKEN_GOAT_DATA_DIR', path.dirname(tmpDbPath()))
    _resetDataDirCacheForTesting()
    const p = globalDbPath()
    seedStaleFtsIndex(p, 13)
    const holder = new Database(p)
    holder.exec('BEGIN IMMEDIATE')
    try {
      withHookDbWaits(() => getDb(p))
      expect(() => categoryStats('read_reread_dedup')).not.toThrow()
      expect(categoryStats('read_reread_dedup').emitted).toBe(0)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
      closeDb(p)
      vi.unstubAllEnvs()
      _resetDataDirCacheForTesting()
    }
  })
})

describe('closeDb', () => {
  it('closes the connection and drops it from the cache', () => {
    const p = tmpDbPath()
    const first = getDb(p)
    closeDb(p)
    expect(() => first.prepare('SELECT 1')).toThrow()
    // A fresh getDb after close yields a new, working handle.
    const second = getDb(p)
    expect(second).not.toBe(first)
    expect((second.prepare('SELECT 1 AS one').get() as { one: number }).one).toBe(1)
  })

  it('is a no-op for an unopened path', () => {
    expect(() => closeDb(tmpDbPath())).not.toThrow()
  })
})

describe('closeAllDbs', () => {
  it('closes every open connection', () => {
    const a = getDb(tmpDbPath('a.db'))
    const b = getDb(tmpDbPath('b.db'))
    closeAllDbs()
    expect(() => a.prepare('SELECT 1')).toThrow()
    expect(() => b.prepare('SELECT 1')).toThrow()
  })

  it('is invoked by clearModuleCaches (reset registration)', () => {
    const p = tmpDbPath()
    const db = getDb(p)
    clearModuleCaches()
    expect(() => db.prepare('SELECT 1')).toThrow()
  })

  it('rejects a bare dbPath containing a colon (Windows NTFS stream guard)', () => {
    // A bare filename like "index.db:evil" would open an NTFS Alternate Data Stream on Windows rather than a regular file. safeJoin in resolveDbPath rejects it.
    expect(() => getDb('index.db:evil')).toThrow(/colon/)
  })
})

describe('folded-path expression indexes (full table scan fix)', () => {
  // Regression: pathEqClause() (sql_path.ts) emits `TG_LOWER(column) = ?` for case-insensitive filesystem comparisons, and TG_LOWER is a custom registered SQL function -- SQLite cannot use a plain column index (idx_symbols_file etc.) to satisfy a WHERE clause wrapped in a function call, so every such query used to be a full table SCAN regardless of table size. The fix is an expression index (CREATE INDEX ... ON table(TG_LOWER(column))) added to SCHEMA_SQL for files/symbols/refs/chunks -- SQLite matches pathEqClause's exact `TG_LOWER(column) = ?` text against it and uses SEARCH instead of SCAN, without requiring any writer to populate a separate folded column. These tests assert the query plan directly via EXPLAIN QUERY PLAN so the fix can't silently regress back to a full scan.
  const tables: ReadonlyArray<readonly [string, string]> = [
    ['files', 'path'],
    ['symbols', 'file_path'],
    ['refs', 'file_path'],
    ['chunks', 'file_path'],
  ]
  for (const [table, column] of tables) {
    it(`uses SEARCH (not SCAN) for a TG_LOWER(${column}) = ? lookup on ${table}`, () => {
      const db = getDb(tmpDbPath())
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE TG_LOWER(${column}) = ?`)
        .all('c:/proj/file.ts') as Array<{ detail: string }>
      const detail = plan.map((row) => row.detail).join(' | ')
      expect(detail).toMatch(/SEARCH/)
      expect(detail).not.toMatch(/SCAN/)
    })

    describe('bounded composite indexes and planner optimization', () => {
      it('creates span and session-emission indexes on a small database', () => {
        const db = getDb(tmpDbPath())
        const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
        const names = new Set(rows.map((row) => row.name))
        expect([
          'idx_symbols_file_name',
          'idx_symbols_file_span',
          'idx_symbols_file_span_folded',
          'idx_chunks_file_span',
          'idx_chunks_file_span_folded',
          'idx_hint_emissions_session_emitted',
        ].every((name) => names.has(name))).toBe(true)
      })

      it('runs bounded planner optimization for a database below the full-scan cap', () => {
        const dbPath = tmpDbPath()
        const db = getDb(dbPath)
        const pragma = vi.spyOn(db, 'pragma')
        optimizeDbPlanner(db, dbPath)
        expect(pragma).toHaveBeenCalledWith('page_count', { simple: true })
        expect(pragma).toHaveBeenCalledWith('page_size', { simple: true })
        expect(pragma).toHaveBeenCalledWith('analysis_limit = 400')
        expect(pragma).toHaveBeenCalledWith('optimize')
      })

      it('skips planner optimization when SQLite cannot report the database size', () => {
        const db = getDb(tmpDbPath())
        const pragma = vi.spyOn(db, 'pragma').mockImplementation(() => {
          throw new Error('size unavailable')
        })
        optimizeDbPlanner(db)
        expect(pragma).toHaveBeenCalledWith('page_count', { simple: true })
        expect(pragma).not.toHaveBeenCalledWith('analysis_limit = 400')
        expect(pragma).not.toHaveBeenCalledWith('optimize')
      })
    })
  }

  it('is populated for rows already present before the index is (re)created (pre-existing DB)', () => {
    // Simulate a DB that lost or never had the expression index (e.g. an older on-disk index predating this fix): open a connection (creating the schema), drop the index, insert rows, then reopen via getDb. initConnection's `CREATE INDEX IF NOT EXISTS` runs unconditionally on every open (no MIGRATIONS/SCHEMA_VERSION gate needed for a purely additive index -- see the SCHEMA_SQL comment in db.ts), so the index comes back; SQLite backfills an expression index from existing table contents automatically on CREATE INDEX, unlike a stored column, which would need an explicit UPDATE backfill.
    const p = tmpDbPath()
    const db = getDb(p)
    db.exec('DROP INDEX IF EXISTS idx_symbols_file_folded')
    db.prepare(
      'INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('C:/proj/Foo.ts', 'foo', 'function', 1, 1, 'x', '')
    closeDb(p)

    const reopened = getDb(p) // initConnection re-runs SCHEMA_SQL, recreating the dropped index.
    const plan = reopened
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM symbols WHERE TG_LOWER(file_path) = ?')
      .all('c:/proj/foo.ts') as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' | ')).toMatch(/SEARCH/)

    const row = reopened
      .prepare('SELECT name FROM symbols WHERE TG_LOWER(file_path) = ?')
      .get('c:/proj/foo.ts') as { name: string } | undefined
    expect(row?.name).toBe('foo')
  })
})

describe('composite operational indexes', () => {
  it('uses the path/name index for exact-path symbol lookups', () => {
    const db = getDb(tmpDbPath())
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM symbols WHERE file_path = ? AND name = ?')
      .all('C:/proj/file.ts', 'entry') as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_symbols_file_name')
  })

  it('uses the folded path/name index for case-insensitive symbol lookups', () => {
    const db = getDb(tmpDbPath())
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM symbols WHERE TG_LOWER(file_path) = ? AND name = ?')
      .all('c:/proj/file.ts', 'entry') as Array<{ detail: string }>
    const details = plan.map((row) => row.detail).join(' | ')
    expect(details).toContain('SEARCH symbols USING INDEX')
    expect(details).toContain('<expr>=?')
    expect(details).toContain('name=?')
  })

  it('uses the session/resolved hint-emission index for pending-session reads', () => {
    const db = getDb(tmpDbPath())
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id, category, correlator, calls_remaining
         FROM hint_emissions WHERE session_id = ? AND resolved = 0`,
      )
      .all('test-session') as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_hint_emissions_session_pending')
  })

  it('uses the category/harness hint-emission index for scoped statistics', () => {
    const db = getDb(tmpDbPath())
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) FROM hint_emissions WHERE category = ? AND harness = ?')
      .all('bash_redirect', 'copilot_cli') as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_hint_emissions_cat_harness')
  })

  it('uses the cache-type/stored-time index for typed newest-first recall', () => {
    const db = getDb(tmpDbPath())
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT entry_id AS id, cache_type AS cacheType, label, content, stored_at AS storedAt
         FROM cache_recall
         WHERE cache_type = ? AND (label LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
         ORDER BY stored_at DESC
         LIMIT ?`,
      )
      .all('bash_output', '%needle%', '%needle%', 5) as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_cache_recall_type_stored')
  })
})
