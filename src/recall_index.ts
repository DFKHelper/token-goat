/** Cross-cache full-text search index for `token-goat recall`. bash-output, web-output, and mcp-output entries are already persisted through disk_cache.ts's `storeBlob()` at their three write call sites (`storeBashOutput` in bash_output_cache.ts, `storeWebOutput` in web_cache.ts, `storeMcpOutput` in mcp_cache.ts). Each of those calls {@link indexRecallEntry} right after, so the recall index stays current with no separate rebuild step and no second on-disk store to maintain. The index itself is a table in the same SQLite database as the code index (`globalDbPath()`, see db.ts) rather than a second database file, reusing the existing connection-pool/pragma/migration machinery. `cache_recall_fts` is a content-linked FTS5 virtual table over `cache_recall`, defined in db.ts's SCHEMA_SQL/FTS_SQL exactly like `symbols_fts`. FTS5 is confirmed available in the SQLite build Node bundles (symbols_fts already relies on it), but db.ts's schema setup wraps FTS_SQL in a try/catch as defense in depth for a SQLite build that lacks it -- {@link searchRecall} mirrors that by falling back to a plain `LIKE` scan over `cache_recall` (no ranking, most-recent-first) when `cache_recall_fts` does not exist. */

import * as fs from 'node:fs'

import { getDb, getReadDb, pauseTelemetryAfterBusy, telemetryWritesPaused } from './db.js'
import { globalDbPath } from './constants.js'
import { sanitizeFtsQuery } from './index_reader.js'
import { stripAnsiEscapes } from './render/ansi.js'
import { redactSecrets } from './secret_redact.js'
import { snippetAround } from './snippet_window.js'
import { blobPath, DEFAULT_MAX_AGE_MS } from './disk_cache.js'

export type RecallCacheType = 'bash' | 'web' | 'mcp'

// The existing per-type recall command each hit's id resolves through -- mcp entries share bash-output's blob-store subdir but have their own dedicated recall command (mcp-output), see mcp_cache.ts's storeMcpOutput and cli_cached_output.ts's cmdMcpOutput. Lives here, not in cli_recall.ts, so the hook path reads it without loading the recall command's printer.
export const RECALL_COMMAND: Record<RecallCacheType, string> = {
  bash: 'bash-output',
  web: 'web-output',
  mcp: 'mcp-output',
}

export interface RecallHit {
  readonly id: string
  readonly cacheType: RecallCacheType
  readonly label: string
  readonly snippet: string
  readonly storedAt: number
  /** Whether the blob this hit points at is still present on disk -- see {@link blobStillExists}. */
  readonly blobPresent: boolean
}

/** `cache_recall` rows are indexed once and read forever, but the blob they point at (`bash_outputs`/`web_outputs`, via disk_cache.ts's `storeBlob`) is pruned on its own age/count/bytes budget -- see {@link pruneCacheRecallRows}'s doc comment for why age alone cannot guarantee the two stay in sync. mcp entries share bash-output's blob-store subdir (see cli_recall.ts's RECALL_COMMAND comment), so both map to 'bash_outputs' here. */
function subdirForCacheType(cacheType: RecallCacheType): string {
  return cacheType === 'web' ? 'web_outputs' : 'bash_outputs'
}

/** True when the on-disk blob a recall hit points at is still there. Fail-soft: any fs error (permission, traversal) reads as absent rather than throwing out of a best-effort lookup. */
function blobStillExists(cacheType: RecallCacheType, id: string): boolean {
  try {
    const p = blobPath(subdirForCacheType(cacheType), id)
    return p !== null && fs.existsSync(p)
  } catch {
    return false
  }
}

const VALID_TYPES = Object.keys(RECALL_COMMAND) as RecallCacheType[]

/** Rows returned when a caller passes no explicit limit. Exported because the command layer must compute the same effective limit to run its "are there more" probe. A second copy of this number in cli_recall.ts would disagree silently the moment either moved, and the symptom would be a listing that under- or over-reports a remainder rather than anything that fails loudly. */
export const RECALL_DEFAULT_LIMIT = 10

export function isRecallCacheType(value: string): value is RecallCacheType {
  return (VALID_TYPES as readonly string[]).includes(value)
}

/** Strip colour codes, then mask what the strip uncovered: a code between a key and its value had hidden the pair from the masking done before indexing. */
function maskStripped(text: string): string {
  if (!text.includes('\x1b')) return text
  return redactSecrets(stripAnsiEscapes(text)).text
}

/** Persist/refresh one searchable entry keyed by (cacheType, id). Fail-soft: never throws, mirroring disk_cache.ts's `storeBlob` contract, so a recall-indexing failure (e.g. a locked or corrupt index DB) never blocks the cache write it accompanies -- the underlying bash/web/mcp cache entry is still stored and recallable by its own id even if it doesn't become searchable via `recall`. */
export function indexRecallEntry(cacheType: RecallCacheType, id: string, label: string, content: string, storedAt: number): void {
  if (telemetryWritesPaused()) return
  try {
    const db = getDb(globalDbPath())
    db.prepare(
      `INSERT INTO cache_recall (cache_type, entry_id, label, content, stored_at)
       VALUES (@cacheType, @id, @label, @content, @storedAt)
       ON CONFLICT(cache_type, entry_id) DO UPDATE SET
         label = excluded.label,
         content = excluded.content,
         stored_at = excluded.stored_at`,
    // Stripped so a query spanning a colour boundary matches the text a reader sees; the cached blob itself stays raw.
    ).run({ cacheType, id, label: maskStripped(label), content: maskStripped(content), storedAt })
  } catch (e) {
    // Fail-soft: see doc comment above.
    pauseTelemetryAfterBusy(e)
  }
  // Prune on write, mirroring storeBlob()'s own prune-after-write in disk_cache.ts -- both this row's expiry and the blob's age eviction derive from the one shared DEFAULT_MAX_AGE_MS constant, so the two lifetimes cannot drift back apart the way they did before this fix (rows had no expiry at all: 25,062 of 30,655 live rows, 81.8%, were already older than the blob's 24h window, 145.8 MB of text pointing at nothing). This does not by itself guarantee every surviving row has a live blob -- storeBlob also evicts early on count/bytes budgets, an axis this age-only prune can't see -- which is why {@link blobStillExists} additionally gates the printed/JSON pointer at read time regardless of row age.
  if (!telemetryWritesPaused()) pruneCacheRecallRows()
}

/** Delete `cache_recall` rows older than `maxAgeMs` (default: the same {@link DEFAULT_MAX_AGE_MS} disk_cache.ts prunes blobs on), so the recall index's row lifetime cannot silently outlive the blob lifetime again. Bounded by `stored_at` on every call -- safe to interrupt (a partial run just leaves more expired rows for the next write's prune) and safe against a database this function has never seen before (no schema-version assumption beyond the `cache_recall` table this module already owns). Fail-soft, matching every other write path in this module: a prune failure never blocks the insert it accompanies. */
export function pruneCacheRecallRows(maxAgeMs: number = DEFAULT_MAX_AGE_MS): void {
  try {
    const db = getDb(globalDbPath())
    const cutoff = Date.now() - maxAgeMs
    // Naming the types lets idx_cache_recall_type_stored serve the delete; the list is the keys of RECALL_COMMAND, so a new type joins it.
    const marks = VALID_TYPES.map(() => '?').join(', ')
    db.prepare(`DELETE FROM cache_recall WHERE cache_type IN (${marks}) AND stored_at < ?`).run(...VALID_TYPES, cutoff)
  } catch {
    // Fail-soft: see doc comment above.
  }
}

/** The text a `cache_recall` row still holds for an id whose blob file is gone, or null when there is no row or the index cannot be read. The row holds the redacted, colour-stripped text with the label as its first line; nothing cuts it, so it is the whole stored output. One read, made only after a file lookup failed. */
export function heldRecallText(cacheType: RecallCacheType, id: string): string | null {
  try {
    const row = getReadDb(globalDbPath()).prepare('SELECT label, content FROM cache_recall WHERE cache_type = ? AND entry_id = ?').get(cacheType, id) as { label: string | null; content: string | null } | undefined
    if (row === undefined || typeof row.content !== 'string') return null
    const head = `${row.label ?? ''}\n`
    return row.content.startsWith(head) ? row.content.slice(head.length) : row.content
  } catch {
    return null
  }
}

let _ftsAvailable: boolean | null = null

/** Cached per-process check for whether `cache_recall_fts` exists on the current db handle. Reset alongside the rest of the DB layer by registerReset in db.ts closing connections (a fresh getDb() re-runs schema setup, so a stale cached `true` here would only matter if FTS5 support could change within one process's lifetime, which it cannot). */
function hasFtsTable(): boolean {
  if (_ftsAvailable !== null) return _ftsAvailable
  try {
    const db = getReadDb(globalDbPath())
    const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cache_recall_fts'`).get()
    _ftsAvailable = row !== undefined
  } catch {
    _ftsAvailable = false
  }
  return _ftsAvailable
}

/** Test-only: force the next {@link hasFtsTable} check to be recomputed (e.g. after a test closes/reopens the db). */
export function resetRecallFtsCacheForTesting(): void {
  _ftsAvailable = null
}

/** Test-only: delete every row from `cache_recall` (the `cache_recall_ad` AFTER DELETE trigger keeps `cache_recall_fts` in sync automatically). Nonce-prefixed ids keep separate tests' rows from ever matching each other's queries, but SQLite FTS5's `bm25()` ranking is computed from corpus-wide statistics (average document length, total row count) regardless of which rows a query actually matches -- so a ranking-order assertion between two specific rows can flip simply because unrelated rows accumulated earlier in the same shared worker process shifted those corpus statistics. Call this to give a ranking test a clean, single-tenant corpus. */
export function clearRecallEntriesForTesting(): void {
  const db = getDb(globalDbPath())
  db.exec('DELETE FROM cache_recall')
}

/** Build a short, single-line excerpt of `content` centered on the first case-insensitive occurrence of any query token, falling back to a leading slice when no token is found verbatim (e.g. an FTS prefix/stem match). */
function buildSnippet(content: string, query: string, maxLen = 160): string {
  // Rows indexed before write-time stripping still hold raw escape codes, and a snippet is shown to a reader.
  const flat = stripAnsiEscapes(content).replace(/\s+/g, ' ').trim()
  const tokens = query.split(/\s+/).filter(Boolean)
  let idx = -1
  const lowerFlat = flat.toLowerCase()
  for (const token of tokens) {
    const at = lowerFlat.indexOf(token.toLowerCase())
    if (at !== -1) {
      idx = at
      break
    }
  }
  return snippetAround(flat, Math.max(0, idx), maxLen)
}

/** Quote each whitespace-separated token of `query` as an FTS5 string literal via the shared {@link sanitizeFtsQuery} (index_reader.ts), so arbitrary user input -- including FTS5 operators like `-`, `*`, `:`, `(` -- is always treated as literal text to match rather than risking a MATCH syntax error. Returns null for an all-whitespace/empty query so callers can skip the search instead of running a MATCH against an empty string. */
function toFtsMatchExpr(query: string): string | null {
  if (query.trim().length === 0) return null
  return sanitizeFtsQuery(query)
}

export interface RecallSearchOptions {
  type?: RecallCacheType
  limit?: number
}

/** Filter to known cache types and map raw query rows to {@link RecallHit}s. Shared by ftsSearch and likeSearch, which produce identically-shaped rows from different queries. */
function mapRowsToHits(
  rows: Array<{ id: string; cacheType: string; label: string | null; content: string | null; storedAt: number | null }>,
  snippetQuery: string,
): RecallHit[] {
  return rows
    .filter((r): r is typeof r & { cacheType: RecallCacheType } => isRecallCacheType(r.cacheType))
    .map((r) => ({
      id: r.id,
      cacheType: r.cacheType,
      label: r.label ?? '',
      snippet: buildSnippet(r.content ?? '', snippetQuery),
      storedAt: r.storedAt ?? 0,
      blobPresent: blobStillExists(r.cacheType, r.id),
    }))
}

function ftsSearch(query: string, type: RecallCacheType | undefined, limit: number): RecallHit[] {
  const matchExpr = toFtsMatchExpr(query)
  if (matchExpr === null) return []
  const db = getReadDb(globalDbPath())
  // No alias on cache_recall_fts: aliasing an FTS5 virtual table on the left side of `MATCH` (e.g. `... FROM cache_recall_fts f WHERE f MATCH ?`) throws `no such column: f` in the SQLite build Node bundles (re-confirmed after the move off better-sqlite3) -- a MATCH clause against an FTS5 table must reference the table by its real name. Only the content table (cache_recall) is aliased.
  const rows = (
    type !== undefined
      ? db
          .prepare(
            `SELECT c.entry_id AS id, c.cache_type AS cacheType, c.label AS label, c.content AS content, c.stored_at AS storedAt
             FROM cache_recall_fts
             JOIN cache_recall c ON c.row_id = cache_recall_fts.rowid
             WHERE cache_recall_fts MATCH ? AND c.cache_type = ?
             ORDER BY bm25(cache_recall_fts)
             LIMIT ?`,
          )
          .all(matchExpr, type, limit)
      : db
          .prepare(
            `SELECT c.entry_id AS id, c.cache_type AS cacheType, c.label AS label, c.content AS content, c.stored_at AS storedAt
             FROM cache_recall_fts
             JOIN cache_recall c ON c.row_id = cache_recall_fts.rowid
             WHERE cache_recall_fts MATCH ?
             ORDER BY bm25(cache_recall_fts)
             LIMIT ?`,
          )
          .all(matchExpr, limit)
  ) as Array<{ id: string; cacheType: string; label: string | null; content: string | null; storedAt: number | null }>

  return mapRowsToHits(rows, query)
}

/** Substring fallback used when `cache_recall_fts` is unavailable (see {@link hasFtsTable}'s doc comment). No relevance ranking -- results are ordered most-recently-stored first. */
function likeSearch(query: string, type: RecallCacheType | undefined, limit: number): RecallHit[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  const db = getReadDb(globalDbPath())
  // Backslash must be escaped first -- ESCAPE '\' means an unescaped literal `\` in the pattern (e.g. from a Windows path like `C:\Users`) is otherwise consumed as an escape marker and silently stripped, so the pattern never matches the real backslash in the text.
  const needle = `%${trimmed.replace(/\\/g, '\\\\').replace(/[%_]/g, (c) => `\\${c}`)}%`
  const rows = (
    type !== undefined
      ? db
          .prepare(
            `SELECT entry_id AS id, cache_type AS cacheType, label, content, stored_at AS storedAt
             FROM cache_recall
             WHERE cache_type = ? AND (label LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
             ORDER BY stored_at DESC
             LIMIT ?`,
          )
          .all(type, needle, needle, limit)
      : db
          .prepare(
            `SELECT entry_id AS id, cache_type AS cacheType, label, content, stored_at AS storedAt
             FROM cache_recall
             WHERE label LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\'
             ORDER BY stored_at DESC
             LIMIT ?`,
          )
          .all(needle, needle, limit)
  ) as Array<{ id: string; cacheType: string; label: string | null; content: string | null; storedAt: number | null }>

  return mapRowsToHits(rows, trimmed)
}

/** Test-only: exercises the LIKE fallback directly, without needing to disable the real `cache_recall_fts` schema (dropping/rebuilding an FTS5 virtual table mid-suite corrupts the shared test db). */
export function likeSearchForTesting(query: string, type?: RecallCacheType, limit = 10): RecallHit[] {
  return likeSearch(query, type, limit)
}

/** Browse the cross-cache recall index with no query: every cached entry, newest first, optionally narrowed to one cache type. This is the browse counterpart to {@link searchRecall}, and it exists for the same reason `recall` does at all -- an agent that doesn't know which cache type holds a result shouldn't have to run `bash-history`, `web-history`, and `mcp-history` in turn. Snippets are built with an empty query, which {@link buildSnippet} renders as a leading extract. A missing table or no database yields no rows; any other database error is raised. */
export function listRecentRecall(opts: RecallSearchOptions = {}): RecallHit[] {
  const limit = opts.limit ?? RECALL_DEFAULT_LIMIT
  const columns = `SELECT entry_id AS id, cache_type AS cacheType, label, content, stored_at AS storedAt FROM cache_recall`
  try {
    const db = getReadDb(globalDbPath())
    const rows = (
      opts.type !== undefined
        ? db.prepare(`${columns} WHERE cache_type = ? ORDER BY stored_at DESC LIMIT ?`).all(opts.type, limit)
        : db.prepare(`${columns} ORDER BY stored_at DESC LIMIT ?`).all(limit)
    ) as Array<{ id: string; cacheType: string; label: string | null; content: string | null; storedAt: number | null }>
    return mapRowsToHits(rows, '')
  } catch (err) {
    if (isBenignRecallError(err)) return []
    throw err
  }
}

/** Search the cross-cache recall index. Empty/whitespace-only `query` returns no hits (never returns every entry); a database error other than a missing table or a search-syntax one is raised -- {@link listRecentRecall} is the deliberate "list all" entry point, so that a caller asking to *search* for nothing never silently receives everything. */
export function searchRecall(query: string, opts: RecallSearchOptions = {}): RecallHit[] {
  const limit = opts.limit ?? RECALL_DEFAULT_LIMIT
  if (query.trim() === '') return []
  try {
    if (hasFtsTable()) {
      return ftsSearch(query, opts.type, limit)
    }
    return likeSearch(query, opts.type, limit)
  } catch (err) {
    // A MATCH-syntax edge case toFtsMatchExpr's quoting didn't anticipate degrades to the substring fallback; any other database error reaches the caller, which says so instead of claiming the cache holds nothing.
    if (!isBenignRecallError(err)) throw err
    try {
      return likeSearch(query, opts.type, limit)
    } catch (fallbackErr) {
      if (isBenignRecallError(fallbackErr)) return []
      throw fallbackErr
    }
  }
}

/** A missing table, FTS5 module or column, or a MATCH expression SQLite rejects: an empty answer. Same set as searchSymbolsFts. */
function isBenignRecallError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /no such table|no such module|no such column|fts5: syntax error|malformed MATCH|unterminated string|syntax error/i.test(message)
}
