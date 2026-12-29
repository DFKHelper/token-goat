/** Full-text symbol search split by kind, for the `search` command's symbol and heading channels. Headings and code symbols share one `symbols_fts` table, so an unfiltered query capped at `limit` can come back all headings and leave the symbol channel empty, or the reverse; filtering on `kind` inside the SQL, before the LIMIT, gives each channel its own `limit` rows. This lives here rather than as a parameter on index_reader.ts::searchSymbolsFts because index_reader.ts is an embedding-fingerprint source (scripts/parser-fingerprint.mjs::embedFingerprintSources): any edit to it moves EMBED_FINGERPRINT and makes every user re-embed their whole index, which a search-only filter has no reason to cost. */

import { getReadDb } from '../db.js'
import { foldCase } from '../util.js'
import { sanitizeFtsQuery } from '../index_reader.js'
import type { SymbolEntry } from '../parser_types.js'
import { ownProjectScope } from '../nested_worktrees.js'

/** Which side of the heading/symbol split a query keeps. */
export type SymbolKindFilter = { readonly equals: string } | { readonly notEquals: string }

interface SymbolRow {
  readonly file_path: string
  readonly name: string
  readonly kind: string
  readonly line_start: number
  readonly line_end: number
  readonly body: string | null
  readonly docstring: string | null
  readonly parent: string | null
}

// Equal bm25 scores are ordered for the person reading them: a name spelled as a whole query word, then a name that is one of a word's tokens, then the shorter (closer) name, then the shallower file, and file path, line and row id last so the order is total. Terms arrive as one JSON array parameter so the term count never meets SQLite's variable limit.
const TIE_ORDER =
  'bm25(symbols_fts), CASE WHEN TG_LOWER(s.name) IN (SELECT value FROM json_each(?)) THEN 0 WHEN TG_LOWER(s.name) IN (SELECT value FROM json_each(?)) THEN 1 ELSE 2 END, length(s.name), ' +
  "length(s.file_path) - length(replace(s.file_path, '/', '')), s.file_path, s.line_start, s.id"

interface ExactNameTerms {
  readonly whole: string[]
  readonly tokens: string[]
  /** Whether the query is one word, the only query whose exact-name rows are listed ahead of the bm25 order. */
  readonly single: boolean
}

// A path that isTestFile (util.ts) accepts, as a LIKE pattern list for the stored forward-slash path; `!` escapes the underscore wildcard.
export const TEST_PATH_SQL = "(s.file_path LIKE '%/test/%' OR s.file_path LIKE '%/tests/%' OR s.file_path LIKE 'test/%' OR s.file_path LIKE 'tests/%' OR s.file_path LIKE 'test!_%' ESCAPE '!' OR s.file_path LIKE '%.test.%' OR s.file_path LIKE '%.spec.%' OR s.file_path LIKE '%!_test.%' ESCAPE '!' OR s.file_path LIKE '%/test!_%' ESCAPE '!')"

// For a one-word query a symbol spelled that word comes first, one outside a test file before one inside; every other row keeps the order of TIE_ORDER.
const EXACT_FIRST = `CASE WHEN TG_LOWER(s.name) IN (SELECT value FROM json_each(?)) THEN (CASE WHEN ${TEST_PATH_SQL} THEN 1 ELSE 0 END) ELSE 2 END, `

function runKindFtsQuery(dbPath: string, match: string, queryTerms: ExactNameTerms, limit: number, rootDir: string | undefined, kind: SymbolKindFilter): SymbolEntry[] {
  const scope = rootDir !== undefined ? ownProjectScope('s.file_path', rootDir) : undefined
  const kindClause = 'equals' in kind ? 's.kind = ?' : 's.kind != ?'
  // FTS5's MATCH operator and bm25() must name the FTS table directly: a table alias resolves as a bare column reference.
  const sql =
    `SELECT s.file_path, s.name, s.kind, s.line_start, s.line_end, s.body, s.docstring, s.parent ` +
    `FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.rowid ` +
    `WHERE symbols_fts MATCH ?${scope !== undefined ? ` AND ${scope.clause}` : ''} AND ${kindClause} ORDER BY ${queryTerms.single ? EXACT_FIRST : ''}${TIE_ORDER} LIMIT ?`
  const params: (string | number)[] = [match]
  if (scope !== undefined) params.push(...scope.params)
  params.push('equals' in kind ? kind.equals : kind.notEquals)
  if (queryTerms.single) params.push(JSON.stringify(queryTerms.whole))
  params.push(JSON.stringify(queryTerms.whole), JSON.stringify(queryTerms.tokens), limit)
  const rows = getReadDb(dbPath).prepare(sql).all(...params) as SymbolRow[]
  return rows.map((row) => ({
    filePath: row.file_path,
    name: row.name,
    kind: row.kind,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    body: row.body ?? '',
    docstring: row.docstring ?? '',
    parent: row.parent ?? '',
  }))
}

/** The words a query's MATCH expression searches for, folded the way the database folds a name: sanitizeFtsQuery's own terms (so this cannot drift from the split MATCH uses), as whole words (kept whole, and without wrapping punctuation) and, separately, as the tokens unicode61 would see. */
function exactNameTerms(query: string): ExactNameTerms {
  const words = sanitizeFtsQuery(query, 'OR').split(' OR ').filter((w) => w !== '').map((w) => w.slice(1, -1).replaceAll('""', '"'))
  // The whole word (and the word without wrapping punctuation) stays a term beside its tokens, so `foo_bar` and `$el` still equal a name spelled that way.
  const trimmed = (w: string): string => w.replace(/^[^\p{L}\p{N}_$]+|[^\p{L}\p{N}_$]+$/gu, '')
  const keep = (terms: string[]): string[] => terms.filter((t) => t !== '').map(foldCase)
  return { whole: keep(words.flatMap((w) => [w, trimmed(w)])), tokens: keep(words.flatMap((w) => w.match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [])), single: words.length === 1 }
}

/** Same matching as index_reader.ts::searchSymbolsFts (every term first, any term when that finds nothing), restricted to one side of `kind`, but not the same ordering: this adds a tiebreak for equal bm25 scores (see TIE_ORDER), while index_reader.ts keeps `ORDER BY bm25` alone because editing it moves EMBED_FINGERPRINT and would make every user re-embed their index. Degrades to empty when FTS5 is missing or the MATCH expression is invalid; any other database error is thrown. */
export function searchSymbolsFtsByKind(query: string, limit: number, dbPath: string, rootDir: string | undefined, kind: SymbolKindFilter): SymbolEntry[] {
  const andMatch = sanitizeFtsQuery(query, 'AND')
  if (andMatch === '') return []
  const terms = exactNameTerms(query)
  try {
    const andResults = runKindFtsQuery(dbPath, andMatch, terms, limit, rootDir, kind)
    if (andResults.length > 0) return andResults
    const orMatch = sanitizeFtsQuery(query, 'OR')
    if (orMatch === andMatch) return andResults
    return runKindFtsQuery(dbPath, orMatch, terms, limit, rootDir, kind)
  } catch (err) {
    // Only a missing FTS table or a bad MATCH expression is an empty answer; any other database error reaches the caller, which names the failed channel instead of claiming absence.
    if (isBenignFtsError(err)) return []
    throw err
  }
}

/** A missing FTS5 table or module, or a MATCH expression SQLite rejects: the same set index_reader.ts::searchSymbolsFts answers with an empty list. */
function isBenignFtsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /no such table|no such module|no such column|fts5: syntax error|malformed MATCH|unterminated string|syntax error/i.test(message)
}
