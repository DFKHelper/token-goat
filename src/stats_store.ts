/** Stats ledger lives in stats.db so a global.db writer cannot busy-fail recordStat. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import Database from './sqlite_driver.js'
import type { SqliteDatabase } from './sqlite_driver.js'
import { WAL_SIZE_LIMIT_PRAGMA } from './db.js'
import { dataDir, dataDirForHome } from './constants.js'
import { ensureDirSync } from './util.js'

/** Four stats tables. global.db may still hold copies from older processes; this opener does not touch them. */
export const STATS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  bytes_saved INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  harness TEXT,
  traceparent TEXT,
  tg_version TEXT,
  duration_ms INTEGER,
  tool TEXT,
  queue_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stats_ts ON stats(ts);
CREATE INDEX IF NOT EXISTS idx_stats_kind ON stats(kind);
CREATE INDEX IF NOT EXISTS idx_stats_ts_kind ON stats(ts, kind);
CREATE TABLE IF NOT EXISTS stats_daily_rollup (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT '',
  tg_version TEXT NOT NULL DEFAULT '',
  events INTEGER NOT NULL DEFAULT 0,
  bytes_saved INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, harness, tg_version)
);
CREATE INDEX IF NOT EXISTS idx_stats_daily_rollup_day ON stats_daily_rollup(day);
CREATE TABLE IF NOT EXISTS stats_maintenance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_rollup_ts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS stats_flags (
  name TEXT PRIMARY KEY,
  set_ts INTEGER NOT NULL
);
`

/** Short on purpose: a lost stats row is a measurement, not a result. Do not raise this to the indexer budget. */
export const STATS_WRITE_BUSY_TIMEOUT_MS = 200

export function statsDbPath(homeDir?: string): string {
  const base = homeDir ? dataDirForHome(homeDir) : dataDir()
  return path.join(base, 'stats.db')
}

export function statsDbPathIn(dir: string): string {
  return path.join(dir, 'stats.db')
}

function tune(db: SqliteDatabase): void {
  db.pragma(`busy_timeout = ${STATS_WRITE_BUSY_TIMEOUT_MS}`)
  db.pragma(WAL_SIZE_LIMIT_PRAGMA)
  db.pragma('journal_mode = WAL')
  if (String(db.pragma('journal_mode', { simple: true })).toLowerCase() === 'wal') {
    db.pragma('synchronous = NORMAL')
  }
}

/** Own connection. Creates the four stats tables. Does not open global.db. */
export function openStatsDb(homeDir?: string): SqliteDatabase {
  const dbPath = statsDbPath(homeDir)
  ensureDirSync(path.dirname(dbPath))
  const db = new Database(dbPath, { timeout: STATS_WRITE_BUSY_TIMEOUT_MS })
  try {
    tune(db)
    db.exec(STATS_SCHEMA_SQL)
    return db
  } catch (err) {
    try { db.close() } catch { /* close is best-effort */ }
    throw err
  }
}

export function withStatsWriteDb(write: (db: SqliteDatabase) => void, homeDir?: string): void {
  const db = openStatsDb(homeDir)
  try {
    write(db)
  } finally {
    try { db.close() } catch { /* close is best-effort */ }
  }
}

const STATS_COLS = ['id', 'ts', 'kind', 'tokens_saved', 'bytes_saved', 'detail', 'harness', 'traceparent', 'tg_version', 'duration_ms', 'tool', 'queue_ms'] as const
const ROLLUP_COLS = ['day', 'kind', 'harness', 'tg_version', 'events', 'bytes_saved', 'tokens_saved'] as const
const FLAG_COLS = ['name', 'set_ts'] as const

function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function readonlyUri(filePath: string): string {
  const posix = filePath.replace(/\\/g, '/')
  const prefixed = posix.startsWith('/') ? posix : `/${posix}`
  return `file:${encodeURI(prefixed)}?mode=ro`
}

function tableColumns(db: SqliteDatabase, schema: string, table: string): Set<string> | null {
  const present = db.prepare(
    `SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(table)
  if (present === undefined) return null
  const rows = db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

function project(cols: readonly string[], have: Set<string>): string {
  return cols.map((col) => (have.has(col) ? col : `NULL AS ${col}`)).join(', ')
}

function attachReadonly(db: SqliteDatabase, schema: string, filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false
  try {
    db.exec(`ATTACH DATABASE ${sqlQuote(readonlyUri(filePath))} AS ${schema}`)
    return true
  } catch {
    try {
      db.exec(`DETACH DATABASE ${schema}`)
    } catch { /* attach never landed */ }
    try {
      db.exec(`ATTACH DATABASE ${sqlQuote(filePath)} AS ${schema}`)
      db.exec(`PRAGMA ${schema}.query_only = ON`)
      return true
    } catch {
      try { db.exec(`DETACH DATABASE ${schema}`) } catch { /* not attached */ }
      return false
    }
  }
}

/** Copy attached rows into a main-schema table. A view cannot reference an attached database. A source table that is absent stays absent, so a missing harness column or rollup table is still visible. */
function materialize(db: SqliteDatabase, name: string, table: string, cols: readonly string[], schemas: readonly string[]): void {
  const haveBySchema = new Map<string, Set<string>>()
  const unionHave = new Set<string>()
  for (const schema of schemas) {
    const have = tableColumns(db, schema, table)
    if (have === null) continue
    haveBySchema.set(schema, have)
    for (const col of cols) if (have.has(col)) unionHave.add(col)
  }
  const selected = cols.filter((col) => unionHave.has(col))
  if (selected.length === 0) return
  const arms = [...haveBySchema].map(([schema, have]) => `SELECT ${project(selected, have)} FROM ${schema}.${table}`)
  db.exec(`CREATE TABLE ${name} AS ${arms.join(' UNION ALL ')}`)
}

function openClass(filePath: string): 'ok' | 'locked' | 'unreadable' {
  try {
    const probe = new Database(filePath, { readonly: true, fileMustExist: true, timeout: STATS_WRITE_BUSY_TIMEOUT_MS })
    probe.close()
    return 'ok'
  } catch (err) {
    const code = (err as { code?: string }).code ?? ''
    return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' ? 'locked' : 'unreadable'
  }
}

export interface StatsLedgerOptions {
  homeDir?: string | undefined
  dataDir?: string | undefined
  /** Named stats file, attached even when it is not stats.db or global.db. Corrupt throws; a lock is skipped. */
  sourceFile?: string | undefined
}

/** Read stats.db unioned with leftover global.db stats rows. A locked global.db is skipped. */
export function readStatsLedger(options: StatsLedgerOptions = {}): SqliteDatabase {
  const dir = options.dataDir ?? (options.homeDir ? dataDirForHome(options.homeDir) : dataDir())
  const db = new Database(':memory:')
  db.pragma(`busy_timeout = ${STATS_WRITE_BUSY_TIMEOUT_MS}`)
  const wanted = [path.join(dir, 'stats.db'), path.join(dir, 'global.db')]
  if (options.sourceFile !== undefined) wanted.push(options.sourceFile)
  const seen = new Set<string>()
  const schemas: string[] = []
  let index = 0
  for (const filePath of wanted) {
    const key = path.resolve(filePath).toLowerCase()
    if (seen.has(key) || !fs.existsSync(filePath)) continue
    seen.add(key)
    const named = options.sourceFile !== undefined && path.resolve(filePath).toLowerCase() === path.resolve(options.sourceFile).toLowerCase()
    const schema = `src${index}`
    index += 1
    if (attachReadonly(db, schema, filePath)) {
      schemas.push(schema)
      continue
    }
    if (named && openClass(filePath) !== 'locked') {
      db.close()
      throw new Error('stats file is not a readable database')
    }
  }
  materialize(db, 'stats', 'stats', STATS_COLS, schemas)
  materialize(db, 'stats_daily_rollup', 'stats_daily_rollup', ROLLUP_COLS, schemas)
  materialize(db, 'stats_flags', 'stats_flags', FLAG_COLS, schemas)
  return db
}
