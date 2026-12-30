/** Narrow schema summary + read-only query extraction for `token-goat sqlite-schema` / `sqlite-query`, so a project's `.db`/`.sqlite`/`.sqlite3` fixture never needs a raw-byte `Read` (useless) or a shelled-out `sqlite3` CLI (may not be installed, unstructured output) just to answer "what tables does this have" or "what's in table X where Y = Z". Matches the project's "no premature abstraction" bar (see csv_query.ts / json_query.ts for the same philosophy applied to CSV/JSON). Security posture (sqlite-query only executes text an agent -- or a prompt-injection payload embedded in file content the agent is processing -- hands it, so this is a trust boundary): 1. The connection itself is opened `{ readonly: true }` (a real, supported libsqlite3 option -- SQLite's core refuses any write at the OS/VFS level under `SQLITE_OPEN_READONLY`, independent of anything the SQL text says). 2. `validateReadOnlySelect` rejects the SQL text itself before it ever reaches `db.prepare()`: single-statement only (no `;`-separated multi-statement injection), must start with `SELECT` or `WITH` (CTE prefix), and must not contain any data-modification/DDL/transaction/attach/pragma keyword anywhere outside a string literal or comment. 3. `stmt.reader` (SQLite's own "does this statement return rows" classification) is checked after `prepare()` as a third, independent layer -- catches any statement shape our keyword scan didn't anticipate. Row/execution cap: the SQLite driver is synchronous and exposes no query-cancellation or progress-handler hook (verified against the installed 11.10.0 -- no `interrupt`/`progress` on `Database`/`Statement`), so there is no real wall-clock timeout available. The mitigation is a hard cap on rows pulled from the result iterator (`stmt.iterate()`, not `stmt.all()`, so we stop asking SQLite to produce more rows the moment the cap is hit rather than buffering an unbounded array first). This bounds "give me every row of a huge join" -- the common runaway case -- but does NOT bound a single-row aggregate over a pathological cartesian product (e.g. `SELECT COUNT(*) FROM a, b, c`): SQLite must still fully evaluate the join to produce that one row, and no cap on rows *returned* changes that. That residual risk is the same for a `LIMIT`-wrapping approach (an outer `LIMIT` doesn't stop the inner scan either), so it isn't a reason to prefer one mitigation over the other; documented here rather than silently assumed away. */

import * as fs from 'node:fs'
import { displaySafeText } from './paths.js'
import { assertReadAllowed } from './read_deny.js'
import Database from './sqlite_driver.js'
import type { SqliteDatabase } from './sqlite_driver.js'
import { echoedValue } from './hint_suggestion_guard.js'

/** Hard cap on rows pulled from a query's result iterator, independent of any caller-supplied `--head`. Bounds worst-case memory/time for "return everything" queries against a huge table or join; a caller wanting a smaller slice still uses `--head` on top of this. */
export const SQLITE_QUERY_ROW_CAP = 5000
/** The most row bytes a query holds in memory before it stops reading: 5000 rows of 100 KB cells would otherwise be 500 MB. */
export const SQLITE_QUERY_BYTE_CAP = 8 * 1024 * 1024

// First 16 bytes of every valid SQLite database file (the fixed "SQLite format 3\0" header magic) -- checked before ever handing the path to SQLite, so a non-database file (or a corrupt one whose header is intact but body isn't) gets a clean "not a SQLite database" message instead of an opaque native-addon exception.
const SQLITE_MAGIC = Buffer.from([0x53,0x51,0x4c,0x69,0x74,0x65,0x20,0x66,0x6f,0x72,0x6d,0x61,0x74,0x20,0x33,0x00])

// Bytes 18 and 19 of the header are the file-format write and read versions: 2 for both means the database is in WAL mode (https://www.sqlite.org/fileformat2.html#file_format_version_numbers).
const SQLITE_HEADER_WAL_VERSION_END = 20

function readMagicBytes(filePath: string, length = SQLITE_MAGIC.length): Buffer | null {
  let fd: number
  try {
    fd = fs.openSync(filePath, 'r')
  } catch {
    return null
  }
  try {
    const buf = Buffer.alloc(length)
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
    return bytesRead === buf.length ? buf : null
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

/** True when `filePath` exists and its first 16 bytes match the SQLite file-header magic. Does not guarantee the rest of the file is well-formed (a truncated/corrupt body still opens the header check but fails later at `db.prepare()`/query time, which is caught separately). */
export function isSqliteFile(filePath: string): boolean {
  const magic = readMagicBytes(filePath)
  return magic !== null && magic.equals(SQLITE_MAGIC)
}

/** True only for a closed WAL database: the header says WAL (any header read error means no) and no `-wal` or `-journal` file sits beside it, under its own name or its resolved one. Only then is the main file the whole database, so it can be opened immutable: a plain read-only open of a closed WAL database creates a `-shm` and a `-wal` beside it, and fails on a read-only folder. A rollback-journal database is never opened immutable, because its plain read holds a shared lock that keeps a writer from tearing the read and leaves no files. With either file present (committed rows still in the WAL, or a hot rollback journal an immutable open would read as half-written) the open stays as it was. An immutable open takes no locks, so a writer that starts after this check can still change what the open reads; a one-shot read of a closed WAL database accepts that. */
function canOpenImmutable(filePath: string): boolean {
  const header = readMagicBytes(filePath, SQLITE_HEADER_WAL_VERSION_END)
  if (header === null || header[18] !== 2 || header[19] !== 2) return false
  const bases = new Set([filePath])
  try {
    bases.add(fs.realpathSync(filePath))
  } catch {
    return false
  }
  for (const base of bases) {
    if (fs.existsSync(`${base}-wal`) || fs.existsSync(`${base}-journal`)) return false
  }
  return true
}

/** Opens `filePath` as a read-only SQLite connection. Never creates a file (fileMustExist) and never accepts a path that doesn't exist or doesn't look like a SQLite database -- both fail fast with a plain Error instead of reaching the native addon with a bogus path. */
export function openReadonlySqlite(filePath: string): SqliteDatabase {
  assertReadAllowed(filePath)
  if (!fs.existsSync(filePath)) {
    throw new Error(`file not found: ${displaySafeText(filePath)}`)
  }
  if (!isSqliteFile(filePath)) {
    throw new Error(`not a valid SQLite database (bad file header): ${displaySafeText(filePath)}`)
  }
  try {
    return new Database(filePath, { readonly: true, fileMustExist: true, immutable: canOpenImmutable(filePath) })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(`failed to open SQLite database: ${msg}`, { cause: e })
  }
}

export function quoteIdent(name: string): string {
  // PRAGMA statements can't take bound (`?`) parameters in SQLite -- the table/index name has to be interpolated into the statement text. Standard SQLite double-quoted-identifier escaping (embedded `"` doubled) makes this safe even though the name isn't attacker input in the adversarial sense (it always comes from this same database's own sqlite_master, not from the CLI caller).
  return `"${name.replace(/"/g, '""')}"`
}

export interface SqliteColumnInfo {
  name: string
  type: string
  notNull: boolean
  primaryKey: boolean
  defaultValue: string | null
}

export interface SqliteIndexInfo {
  name: string
  unique: boolean
  columns: string[]
}

export interface SqliteForeignKeyInfo {
  table: string
  from: string
  /** Null for a key declared without a column list (`REFERENCES notes`). */
  to: string | null
}

export interface SqliteTableInfo {
  name: string
  /** `virtual` is a `CREATE VIRTUAL TABLE`; its `module` names the implementation (`vec0`, `fts5`). */
  kind: 'table' | 'view' | 'virtual'
  /** The module a virtual table is declared USING; absent for ordinary tables and views. */
  module?: string
  /** The CREATE statement, kept only for a virtual table SQLite could not describe because its module is not loaded here: there the statement is the only schema there is. */
  createSql?: string
  /** True when SQLite refused to describe this virtual table; columns, indexes and the row count are then empty rather than guessed. */
  moduleNotLoaded?: boolean
  /** The error SQLite gave describing a view (for example a view over a dropped table); its CREATE statement is kept beside it and the columns are empty. */
  error?: string
  columns: SqliteColumnInfo[]
  indexes: SqliteIndexInfo[]
  foreignKeys: SqliteForeignKeyInfo[]
  /** Row count via `SELECT COUNT(*)`, or null when that count itself fails (e.g. a view over a missing/broken dependency). */
  rowCount: number | null
}

/** The module of a `CREATE VIRTUAL TABLE ... USING module(...)` statement, or null when the statement is not one. */
function virtualTableModule(createSql: string | null | undefined): string | null {
  if (typeof createSql !== 'string') return null
  const m = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*?\bUSING\s+["'`[]?(\w+)/i.exec(createSql)
  return m === null ? null : (m[1] ?? null)
}

export interface SqliteSchemaResult {
  tables: SqliteTableInfo[]
}

interface TableInfoRow {
  name: string
  type: string
  notnull: number
  pk: number
  dflt_value: string | null
  /** `table_xinfo` only: 1 is a hidden column of a virtual table; generated columns carry 2 or 3 and are kept. */
  hidden?: number
}
interface IndexListRow {
  name: string
  unique: number
}
interface IndexInfoRow {
  name: string
}
interface ForeignKeyRow {
  table: string
  from: string
  to: string | null
}

function listUserSqliteObjects(db: SqliteDatabase): Array<{ name: string; type: string; sql: string | null }> {
  const shadowNames = new Set(
    (db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  )
  const objects = db
    // `_` is literal here. SQLite reserves the `sqlite_` prefix for its own tables; actual virtual-table shadows are identified by pragma_table_list rather than guessed from their names.
    .prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all() as Array<{ name: string; type: string; sql: string | null }>
  return objects.filter((object) => !shadowNames.has(object.name))
}

/** Structural summary of a SQLite database: every table/view with its column list (name, declared type, nullable/PK flags from `PRAGMA table_info`), indexes (`PRAGMA index_list` + `PRAGMA index_info`), foreign keys (`PRAGMA foreign_key_list`), and a row count. Mirrors what `outlineJson` does for JSON structure -- concise structural facts, not a dump. */
export function getSqliteSchema(filePath: string): SqliteSchemaResult {
  const db = openReadonlySqlite(filePath)
  try {
    const objects = listUserSqliteObjects(db)

    const tables: SqliteTableInfo[] = objects.map((o) => {
      const module = virtualTableModule(o.sql)
      try {
        return describeOne(db, o, module)
      } catch (e) {
        // One object SQLite cannot describe must not take the listing of every other table with it: a virtual table whose module (sqlite-vec's vec0, in token-goat's own index DBs) is not loaded in this process, or a view over a table that no longer exists. Anything else that throws on an ordinary table is not ours to swallow.
        if (module === null) {
          if (o.type !== 'view') throw e
          const error = e instanceof Error ? e.message : String(e)
          return { name: o.name, kind: 'view', ...(o.sql !== null ? { createSql: o.sql } : {}), error, columns: [], indexes: [], foreignKeys: [], rowCount: null }
        }
        return { name: o.name, kind: 'virtual', module, ...(o.sql !== null ? { createSql: o.sql } : {}), moduleNotLoaded: true, columns: [], indexes: [], foreignKeys: [], rowCount: null }
      }
    })

    return { tables }
  } finally {
    db.close()
  }
}

function describeOne(db: SqliteDatabase, o: { name: string; type: string }, module: string | null): SqliteTableInfo {
  const columns: SqliteColumnInfo[] = (db.prepare(`PRAGMA table_xinfo(${quoteIdent(o.name)})`).all() as TableInfoRow[]).filter((c) => c.hidden !== 1).map(
    (c) => ({
      name: c.name,
      type: c.type || '',
      notNull: c.notnull === 1,
      primaryKey: c.pk > 0,
      defaultValue: c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
    }),
  )

  const indexes: SqliteIndexInfo[] = (db.prepare(`PRAGMA index_list(${quoteIdent(o.name)})`).all() as IndexListRow[]).map(
    (idx) => {
      const idxColumns = (db.prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`).all() as IndexInfoRow[]).map((c) => c.name)
      return { name: idx.name, unique: idx.unique === 1, columns: idxColumns }
    },
  )

  const foreignKeys: SqliteForeignKeyInfo[] = (
    db.prepare(`PRAGMA foreign_key_list(${quoteIdent(o.name)})`).all() as ForeignKeyRow[]
  ).map((fk) => ({ table: fk.table, from: fk.from, to: fk.to }))

  let rowCount: number | null
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(o.name)}`).get() as { c: number }
    rowCount = row.c
  } catch {
    // A view over a missing/broken dependency, or any other count failure -- report the table/view's shape without a row count rather than failing the whole schema summary.
    rowCount = null
  }

  if (module !== null) return { name: o.name, kind: 'virtual', module, columns, indexes, foreignKeys, rowCount }
  return { name: o.name, kind: o.type === 'view' ? 'view' : 'table', columns, indexes, foreignKeys, rowCount }
}

export function formatSqliteSchema(result: SqliteSchemaResult): string {
  if (result.tables.length === 0) return '(no tables or views found)'
  return result.tables
    .map((t) => {
      const kind = t.kind === 'virtual' ? `virtual table: ${displaySafeText(t.module ?? '?')}${t.moduleNotLoaded === true ? '; module not loaded' : ''}` : t.kind
      const lines = [`${displaySafeText(t.name)}  (${kind}${t.rowCount !== null ? `, ${t.rowCount} row${t.rowCount === 1 ? '' : 's'}` : ''})`]
      // Without the module SQLite cannot list the columns, so the CREATE statement is the whole schema there is; print it rather than an empty table.
      if (t.createSql !== undefined) lines.push(`  ${displaySafeText(t.createSql.replace(/\s+/g, ' ').trim())}`)
      if (t.error !== undefined) lines.push(`  error: ${displaySafeText(t.error)}`)
      for (const c of t.columns) {
        const flags = [c.primaryKey ? 'PK' : null, c.notNull ? 'NOT NULL' : null, c.defaultValue !== null ? `DEFAULT ${c.defaultValue}` : null]
          .filter((f): f is string => f !== null)
          .join(' ')
        lines.push(`  ${displaySafeText(c.name)} ${displaySafeText(c.type || '(untyped)')}${flags ? `  ${flags}` : ''}`)
      }
      if (t.indexes.length > 0) {
        lines.push('  indexes:')
        for (const idx of t.indexes) {
          lines.push(`    ${displaySafeText(idx.name)}${idx.unique ? ' (unique)' : ''}: ${displaySafeText(idx.columns.join(', '))}`)
        }
      }
      if (t.foreignKeys.length > 0) {
        lines.push('  foreign keys:')
        for (const fk of t.foreignKeys) {
          // A key declared `REFERENCES notes` with no column list reports no target column; print the table alone.
          const target = fk.to === null || fk.to === undefined || fk.to === '' ? fk.table : `${fk.table}.${fk.to}`
          lines.push(`    ${displaySafeText(fk.from)} -> ${displaySafeText(target)}`)
        }
      }
      return lines.join('\n')
    })
    .join('\n\n')
}

export interface SqliteTableSummary {
  name: string
  kind: 'table' | 'view' | 'virtual'
  /** The module a virtual table is declared USING (`vec0`, `fts5`); absent otherwise. */
  module?: string
  rowCount: number | null
  columnCount: number
}

/** Ultra-compact table inventory for a SQLite database: lists each table/view with its row count and column count in one line per table, consuming ~90% fewer tokens than a full schema dump when an agent only needs to know what tables exist and how large they are. */
export function getSqliteTables(filePath: string): SqliteTableSummary[] {
  const db = openReadonlySqlite(filePath)
  try {
    const objects = listUserSqliteObjects(db)

    return objects.map((o) => {
      const module = virtualTableModule(o.sql)
      let columnCount: number
      try {
        const cols = db.prepare(`PRAGMA table_xinfo(${quoteIdent(o.name)})`).all() as TableInfoRow[]
        columnCount = cols.filter((c) => c.hidden !== 1).length
      } catch {
        columnCount = 0
      }

      let rowCount: number | null
      try {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(o.name)}`).get() as { c: number }
        rowCount = row.c
      } catch {
        rowCount = null
      }

      return {
        name: o.name,
        kind: module !== null ? 'virtual' : o.type === 'view' ? 'view' : 'table',
        ...(module !== null ? { module } : {}),
        rowCount,
        columnCount,
      }
    })
  } finally {
    db.close()
  }
}

export function formatSqliteTables(tables: SqliteTableSummary[]): string {
  if (tables.length === 0) return '(no tables or views found)'
  return tables
    .map((t) => {
      const parts: string[] = [t.kind === 'virtual' ? `virtual table: ${displaySafeText(t.module ?? '?')}` : t.kind]
      if (t.rowCount !== null) {
        parts.push(`${t.rowCount.toLocaleString()} row${t.rowCount === 1 ? '' : 's'}`)
      }
      // A virtual table whose module is not loaded reports no columns at all; saying '0 cols' would read as an empty table.
      if (t.kind !== 'virtual' || t.columnCount > 0) parts.push(`${t.columnCount} col${t.columnCount === 1 ? '' : 's'}`)
      return `${displaySafeText(t.name)}  (${parts.join(', ')})`
    })
    .join('\n')
}

// Keywords that mutate data/schema, change transaction state, or reach outside this one database file (ATTACH). Checked as whole words against the SQL text with string literals and comments stripped out first, so a literal like `WHERE note = 'please DELETE me'` or a `-- DROP the old rows first` comment never trips the scan. `REPLACE` gets special treatment below: SQLite also has a scalar `replace(x, y, z)` string function, so a bare word-boundary match on `REPLACE` would reject a completely read-only `SELECT replace(name, 'a', 'b') ...`.
const FORBIDDEN_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'TRUNCATE',
  'VACUUM',
  'REINDEX',
  'PRAGMA',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'GRANT',
  'REVOKE',
]

/** Replaces the contents of string/quoted-identifier literals and comments with spaces (preserving overall shape, not positions) so keyword/semicolon scanning below never matches text that's actually inert data or commentary rather than SQL syntax. */
function stripSqlLiteralsAndComments(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      out += ' '
      i++
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === '[') {
      out += ' '
      i++
      while (i < n && sql[i] !== ']') i++
      if (i < n) i++
      continue
    }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/** Rejects anything that isn't a single, read-only `SELECT` (optionally CTE-prefixed via `WITH`/`WITH RECURSIVE`) statement. Throws with a specific reason on failure; returns nothing on success. This is the SQL-text half of sqlite-query's defense-in-depth -- the connection is also opened read-only (openReadonlySqlite), and `stmt.reader` is re-checked after prepare(). */
export function validateReadOnlySelect(sql: string): void {
  const stripped = stripSqlLiteralsAndComments(sql)
  const trimmed = stripped.trim()
  if (trimmed === '') {
    throw new Error('empty query')
  }

  const withoutTrailingSemicolons = trimmed.replace(/;+\s*$/, '')
  if (withoutTrailingSemicolons.includes(';')) {
    throw new Error('multiple statements are not allowed (sqlite-query accepts exactly one read-only SELECT statement)')
  }

  const upper = withoutTrailingSemicolons.toUpperCase()
  if (!/^(SELECT|WITH)\b/.test(upper.trimStart())) {
    throw new Error('only SELECT statements are allowed (sqlite-query is read-only)')
  }

  for (const kw of FORBIDDEN_KEYWORDS) {
    if (new RegExp(`\\b${kw}\\b`).test(upper)) {
      throw new Error(`statement contains forbidden keyword ${echoedValue(kw)} (sqlite-query only allows read-only SELECT queries)`)
    }
  }
  // REPLACE is only forbidden as the "REPLACE INTO ..." / "INSERT OR REPLACE" statement form, not as the scalar replace(...) function -- reject a bare REPLACE keyword only when it is NOT immediately followed by '(' (a function call).
  if (/\bREPLACE\b(?!\s*\()/.test(upper)) {
    throw new Error('statement contains forbidden keyword "REPLACE" (sqlite-query only allows read-only SELECT queries)')
  }
}

// A 64-bit SQLite INTEGER column (large snowflake/hash IDs, nanosecond timestamps) can exceed Number.MAX_SAFE_INTEGER. The driver's default (non-safe-integer) mode silently rounds such a value to the nearest representable double when reading it back -- e.g. 9223372036854775807 comes back as 9223372036854776000, with no error and no indication the value was corrupted. runReadOnlySqliteQuery below reads with safeIntegers enabled and normalizes each value through {@link normalizeSqliteScalar} instead: safe-range integers stay plain numbers (unchanged behavior), and out-of-range ones become an exact decimal string rather than a lossy number -- so a raw JS `bigint` (which JSON.stringify cannot serialize) never actually reaches a caller.
export type SqliteScalar = string | number | null | Uint8Array

export interface SqliteQueryRow {
  [column: string]: SqliteScalar
}

export interface SqliteQueryResult {
  columns: string[]
  rows: SqliteQueryRow[]
  /** True when the result was truncated by SQLITE_QUERY_ROW_CAP (more rows existed than were fetched from the iterator). Independent of any caller-side `--head` limiting. */
  rowCapped: boolean
  /** True when the read stopped one row past the caller's `limit`: more rows existed than it asked for. */
  limitCut?: boolean
  /** True when the read stopped because the rows held reached the byte cap. */
  byteCapped?: boolean
}

/** Runs a validated, read-only `SELECT` against `filePath` and returns up to `rowCap` rows. Iterates (`stmt.iterate()`) rather than buffering the whole result (`stmt.all()`) so a runaway "return everything" query stops pulling rows from SQLite the moment the cap is hit, instead of materializing an unbounded array first. See the module doc for why this does not bound a single-row pathological aggregate. */
/** Converts one raw SQLite result value (read with `safeIntegers(true)`, so every SQLite INTEGER column arrives as a `bigint`) into a {@link SqliteScalar}: a `bigint` that still fits a safe JS number converts to a plain `number` (identical to the pre-existing non-safe-integer behavior for the overwhelmingly common case), while one that doesn't converts to its exact decimal string instead of silently rounding -- see the {@link SqliteScalar} module doc. */
function normalizeSqliteScalar(value: unknown): SqliteScalar {
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
  }
  return value as SqliteScalar
}

function normalizeSqliteRow(row: Record<string, unknown>): SqliteQueryRow {
  const out: SqliteQueryRow = {}
  for (const [k, v] of Object.entries(row)) out[k] = normalizeSqliteScalar(v)
  return out
}

/** A row read as positional values (see SqliteStatement.returnArrays): each value is stored under its column's key. */
function normalizeSqliteArrayRow(keys: readonly string[], values: readonly unknown[]): SqliteQueryRow {
  const out: SqliteQueryRow = {}
  keys.forEach((key, i) => { out[key] = normalizeSqliteScalar(values[i]) })
  return out
}

/** The key each column's value is stored under in a {@link SqliteQueryRow}. A name that appears once keeps its name; each repeated name becomes `colN` (its 1-based position), the naming csv-query uses for the same key collision, with a trailing underscore while a real column already holds that name. */
export function sqliteColumnKeys(columns: readonly string[]): string[] {
  const used = new Set(columns.filter((name) => columns.indexOf(name) === columns.lastIndexOf(name)))
  return columns.map((name, i) => {
    if (columns.indexOf(name) === columns.lastIndexOf(name)) return name
    let key = `col${i + 1}`
    while (used.has(key)) key += '_'
    used.add(key)
    return key
  })
}

/** The size of one row's values in bytes, counting a string by its UTF-8 length and a blob by its length. */
function sqliteRowBytes(row: SqliteQueryRow): number {
  let total = 0
  for (const v of Object.values(row)) {
    total += typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : v instanceof Uint8Array ? v.length : 8
  }
  return total
}

/** `limit` stops the read one row past the rows the caller will show, so a `--head 5` over a big table does not load thousands of rows; `byteCap` stops it once the rows held reach that many bytes (the first row is always kept). */
export function runReadOnlySqliteQuery(filePath: string, sql: string, opts: { rowCap?: number; limit?: number; byteCap?: number } = {}): SqliteQueryResult {
  validateReadOnlySelect(sql)
  const rowCap = opts.rowCap ?? SQLITE_QUERY_ROW_CAP
  const byteCap = opts.byteCap ?? SQLITE_QUERY_BYTE_CAP

  const db = openReadonlySqlite(filePath)
  try {
    let stmt
    try {
      stmt = db.prepare(sql)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(`invalid SQL: ${msg}`, { cause: e })
    }

    // Third defense-in-depth layer: SQLite's own classification of whether this statement produces rows. Catches any non-SELECT shape the keyword scan didn't anticipate (e.g. a future SQLite statement form not yet in FORBIDDEN_KEYWORDS).
    if (!stmt.reader) {
      throw new Error('only read-only SELECT statements are allowed (sqlite-query is read-only)')
    }

    // See the SqliteScalar module doc: without this, a 64-bit INTEGER column value beyond Number.MAX_SAFE_INTEGER is silently rounded to the nearest representable double on the way out, with no error and no indication of the corruption.
    stmt.safeIntegers(true)

    let columns: string[] = []
    try {
      columns = stmt.columns().map((c) => c.name)
    } catch {
      columns = []
    }
    const keys = sqliteColumnKeys(columns)
    const hasRepeatedName = keys.some((key, i) => key !== columns[i])
    if (hasRepeatedName) {
      if (stmt.returnArrays === undefined) throw new Error('this statement cannot return rows as arrays, so duplicate column names cannot be read')
      stmt.returnArrays(true)
    }

    const rows: SqliteQueryRow[] = []
    let rowCapped = false
    let limitCut = false
    let byteCapped = false
    let heldBytes = 0
    for (const row of stmt.iterate()) {
      if (rows.length >= rowCap) {
        rowCapped = true
        break
      }
      if (rows.length > 0 && heldBytes >= byteCap) {
        byteCapped = true
        break
      }
      const normalized = hasRepeatedName ? normalizeSqliteArrayRow(keys, row as unknown[]) : normalizeSqliteRow(row as Record<string, unknown>)
      heldBytes += sqliteRowBytes(normalized)
      rows.push(normalized)
      // One row past the caller's limit is enough to know the limit cut the result; the rest is never read.
      if (opts.limit !== undefined && rows.length > opts.limit) {
        limitCut = true
        break
      }
    }

    return { columns, rows, rowCapped, limitCut, byteCapped }
  } finally {
    db.close()
  }
}

export function formatSqliteCell(value: SqliteScalar | undefined): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Uint8Array) return `<blob ${value.length} bytes>`
  return String(value)
}

export function formatSqliteQueryTable(result: SqliteQueryResult, opts: { headTruncated?: boolean } = {}): string {
  if (result.columns.length === 0 && result.rows.length === 0) return '(no rows)'
  const keys = sqliteColumnKeys(result.columns)
  const lines = [
    result.columns.map(quoteCsvCellLocal).join(','),
    ...result.rows.map((r) => keys.map((key) => quoteCsvCellLocal(formatSqliteCell(r[key]))).join(',')),
  ]
  if (opts.headTruncated === true) {
    lines.push('...(more rows elided; use --head to see more)')
  }
  if (result.rowCapped) {
    lines.push(`...(result truncated at the ${SQLITE_QUERY_ROW_CAP}-row safety cap; narrow the query with WHERE/LIMIT for a complete result)`)
  }
  if (result.byteCapped === true) {
    lines.push(`...(result truncated at the ${SQLITE_QUERY_BYTE_CAP}-byte memory cap; select fewer columns or narrow the query with WHERE/LIMIT for a complete result)`)
  }
  return lines.join('\n')
}

// Local copy of csv_query.ts's quoteCsvCell RFC-4180 quoting rule (comma/quote/newline -> quoted, embedded quotes doubled) so sqlite_query.ts doesn't need a cross-module dependency just for this one formatting helper.
function quoteCsvCellLocal(cell: string): string {
  if (cell.includes(',') || cell.includes('"') || cell.includes('\n') || cell.includes('\r')) {
    return `"${cell.replace(/"/g, '""')}"`
  }
  return cell
}
