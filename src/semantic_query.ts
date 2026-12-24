/** Semantic query side: project-scoped and shared-index search, re-ranking, and the over-fetch and backfill bounds. Reads chunks and chunk_vectors only; the index is written in embeddings.ts, and this module stays out of EMBED_FINGERPRINT so a query-only edit does not re-embed. */

import type { SqliteDatabase } from './sqlite_driver.js'

import { loadConfig } from './config.js'
import { DEFAULT_MODEL } from './embed_model.js'
import {
  DEFAULT_DISTANCE_THRESHOLD,
  QUERY_INSTRUCTION_PREFIX,
  type SearchHit,
  chunkVectorsTableExists,
  embedTexts,
  ensureEmbeddingProvenance,
  isAvailable,
  packVec,
} from './embeddings.js'
import { ownProjectScope } from './nested_worktrees.js'

// Path-segment fragments that mark generated/build/vendored output.
const _GENERATED_PATH_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '.tox',
  'site-packages',
  'bower_components',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
])

// Distance penalty added to generated/build path hits.
const _GENERATED_PATH_PENALTY = 0.5

// Path-segment fragments that mark archival/superseded content -- a design doc under docs/, an old plan under plans/, an archive/ folder, or similar. Deprioritized (not dropped) via semantic.archive_weight so live source wins ties/near-ties but a genuinely much better archival match can still surface. See _pathPriorityPenalty.
const _ARCHIVE_PATH_SEGMENTS = new Set([
  'archive',
  'archived',
  'old',
  'deprecated',
  'plans',
  'drafts',
])

// Filename patterns (matched against the basename) that mark archival/superseded content regardless of directory.
const _ARCHIVE_FILE_RE = /(^changelog|\.bak$|\.orig$)/i

// General docs/markdown paths get a milder penalty than archival content: docs are often genuinely the right answer for a "how does X work" query, so this is a nudge, not a suppression. See semantic.docs_weight.
const _DOCS_FILE_RE = /\.md$/i
const _DOCS_DIR_SEGMENT = 'docs'

// Verbatim-token boost parameters.
const _VERBATIM_TOKEN_BOOST = 0.05
const _MAX_VERBATIM_BOOST = 0.25
const _TOKEN_RE = /\w+/g
const _MIN_TOKEN_LEN = 3

// Over-fetch factor for re-ranking candidates before truncating to k. Exported (matching this file's other public constants' no-underscore naming) so callers like cli.ts's cmdSemantic can over-fetch by the same ratio for mergeNearbyHits headroom, instead of inventing a new one.
export const OVER_FETCH_FACTOR = 4
export const MAX_OVER_FETCH = 100

// The widest ANN scan sqlite-vec will run. Asking for more is refused outright ("k value in knn query too large, provided 8100 and the limit is 4096"), not truncated to the limit, so a scan that grows past it takes semantic matching down for the whole query rather than returning fewer rows. Exported so the fallback's guard and its test can name the same number the library does.
export const VEC_MAX_K = 4096

// sqlite-vec's vec0 `chunk_vectors` table stores only (rowid, embedding) -- there is no file_path/partition column on the vector table itself to scope the ANN (MATCH + k) scan against, so a project-scoped KNN query in one pass isn't available. Instead we over-fetch candidates from the unscoped ANN scan, then post-filter each candidate's chunk metadata (joined by rowid) against the project root. If a caller-provided rootDir filters out too many candidates to satisfy topK, we grow k by BACKFILL_MULTIPLIER and retry -- without this, `token-goat semantic` from project A silently returns chunks from unrelated project B sharing the same machine-wide global.db (see constants.ts).
const BACKFILL_MULTIPLIER = 3

// The retry escalates until the answer is found or the index is exhausted, and is deliberately NOT capped at MAX_OVER_FETCH. A fixed candidate ceiling makes the cap-before-predicate shape load-bearing: k bounds the ANN scan, the project predicate runs afterwards on what survived, so a project whose nearest chunk ranks past the ceiling gets an empty result that the caller cannot distinguish from having nothing to match at all. On a machine-wide global.db that is an ordinary situation, not a pathological one: 150 chunks from other projects sitting closer to the query is a small shared database. Termination is guaranteed by the data rather than by a constant -- `candidateCount < k` means the ANN scan ran out of rows, and the k ceiling below is the row count itself -- and the growth is geometric, so exhausting even a million-vector table costs on the order of a dozen queries rather than one per row.
function countStoredVectors(db: SqliteDatabase): number {
  // Counted from `chunks` rather than from the vec0 table: `chunks` is an ordinary table with an integer primary key, so this is a cheap index count, while a count over a virtual table can degrade into a full vector scan. It is an upper bound (a chunk row can exist with no vector yet), which is the safe direction: an over-estimate only ever permits one extra retry, and that retry terminates on the `candidateCount < k` check instead.
  const row = db.prepare('SELECT count(*) AS n FROM chunks').get() as { n: number } | undefined
  return typeof row?.n === 'number' && Number.isFinite(row.n) ? row.n : 0
}

/** One over-fetch-and-filter pass: KNN-search `k` candidates, then keep only those within `maxDistance` and (when `rootDir` is set) under that project root. Returns the surviving hits plus how many raw candidates the ANN scan returned, so the caller can tell whether growing `k` further could possibly help (or if the vector index is simply exhausted). Exported (not just used internally by searchSemantic) so tests can exercise the project-scoping/backfill SQL directly with a hand-built query vector, without needing a real embedding-model inference call. */
export function fetchScopedHits(
  db: SqliteDatabase,
  queryVec: number[],
  k: number,
  maxDistance: number,
  rootDir: string | undefined,
): { hits: SearchHit[]; candidateCount: number } {
  // sqlite-vec KNN query: both MATCH (the query vector blob) and k (row limit) must appear as WHERE constraints for the virtual table to run an ANN scan. Omitting either causes a full-table scan or an error.
  const stmt = db.prepare(`
    SELECT rowid, distance FROM chunk_vectors
    WHERE embedding MATCH ?
    AND k = ?
    ORDER BY distance ASC
  `)

  const rows = stmt.all(packVec(queryVec), k) as Array<{ rowid: number; distance: number } | undefined>

  if (!rows || rows.length === 0) {
    return { hits: [], candidateCount: 0 }
  }

  // Fetch chunk metadata from the chunks table, scoped to rootDir when provided.
  const scope = rootDir !== undefined ? ownProjectScope('file_path', rootDir) : undefined
  const chunkSql =
    scope !== undefined
      ? `SELECT file_path, start_line, end_line, text, kind FROM chunks WHERE id = ? AND ${scope.clause}`
      : `SELECT file_path, start_line, end_line, text, kind FROM chunks WHERE id = ?`
  const chunkStmt = db.prepare(chunkSql)
  const scopeParams = scope?.params

  // Build hits from rows.
  const hits: SearchHit[] = []
  for (const row of rows) {
    if (!row) {
      continue
    }
    // A distance that is not a finite number never passes. vec0 hands back SQL NULL for a row whose stored vector holds a NaN component, and JavaScript reads that as `null`, which compares as 0 against the threshold and then subtracts as 0 in the re-ranking below -- so a single such row would clear any threshold and sort ahead of every genuine match, in every project sharing the database. Writing one is now refused outright (see embedTexts), and a row already stored by an earlier build is ignored here rather than trusted.
    if (typeof row.distance === 'number' && Number.isFinite(row.distance) && row.distance <= maxDistance) {
      const chunk = (
        scopeParams !== undefined ? chunkStmt.get(row.rowid, ...scopeParams) : chunkStmt.get(row.rowid)
      ) as { file_path: string; start_line: number; end_line: number; text: string; kind: string } | null | undefined
      if (chunk) {
        hits.push({
          filePath: chunk.file_path,
          startLine: chunk.start_line,
          endLine: chunk.end_line,
          kind: chunk.kind,
          distance: row.distance,
          text: chunk.text,
        })
      }
    }
  }

  return { hits, candidateCount: rows.length }
}

/** Rank one project's own chunks exactly, without an ANN scan. The scan above caps the candidate list first and applies the project predicate second, which is why it needs the backfill at all; here the predicate runs first and the cap applies to what survived it, so the nearest in-project chunk cannot be ranked out by chunks belonging to other projects. That ordering is only affordable because the scope predicate is served by an index rather than a scan: `EXPLAIN QUERY PLAN` reports `SEARCH c USING INDEX idx_chunks_file_folded`, the expression index over the folded path, so the distance is computed for the project's rows and not the machine's. Measured on this repository's own index, 19,376 of `global.db`'s 209,251 chunk rows, the pass took 360 ms against the over-fetch's 258 ms -- and a scope so wide it selects everything (a drive root) takes 2,044 ms, which is the worst case this path can reach. `vec_distance_L2` is not a metric choice -- it is the metric vec0's MATCH column already reports, since `chunk_vectors` is declared with no `distance_metric` -- so a hit found this way carries the same number, comparable against the same `maxDistance`, as a hit found by the scan. The finite-distance guard is the one from `fetchScopedHits`, for the same reason. Rows that share a distance are broken by path, then start line, then row id: without that, a cut through a group of equal distances takes an arbitrary subset, and since re-ranking scores text and path rather than distance, the same query over the same database could answer differently on two runs. The row id is what makes the order total -- `chunks` carries no uniqueness constraint on `(file_path, start_line)`, so two chunks of one file can begin on the same line and path and line alone would leave them tied. */
export function fetchScopedExactHits(
  db: SqliteDatabase,
  queryVec: number[],
  limit: number,
  maxDistance: number,
  rootDir: string,
): SearchHit[] {
  const scope = ownProjectScope('c.file_path', rootDir)
  // The threshold runs inside the query and the row limit outside it, in that order. A vector holding a NaN component -- refused on write now, but written by earlier builds -- makes `vec_distance_L2` return SQL NULL, and NULL sorts ahead of every real distance under ASC, so a limit applied before the distance test is spent on rows that are not matches at all: measured on a four-row fixture with two such vectors, `LIMIT 2` returned both NULLs and neither of the two genuine hits. Filtering afterwards in JavaScript cannot recover them, because by then the query has already thrown them away. That is the same cap-before-predicate shape this function exists to remove, one layer down.
  const rows = db
    .prepare(
      `SELECT file_path, start_line, end_line, text, kind, distance FROM (
         SELECT c.id AS id, c.file_path AS file_path, c.start_line AS start_line, c.end_line AS end_line, c.text AS text, c.kind AS kind, vec_distance_L2(v.embedding, ?) AS distance
         FROM chunks c JOIN chunk_vectors v ON v.rowid = c.id
         WHERE ${scope.clause}
       )
       WHERE distance IS NOT NULL AND distance <= ?
       ORDER BY distance ASC, file_path ASC, start_line ASC, id ASC
       LIMIT ?`,
    )
    .all(packVec(queryVec), ...scope.params, maxDistance, limit) as Array<
    { file_path: string; start_line: number; end_line: number; text: string; kind: string; distance: number } | undefined
  >

  const hits: SearchHit[] = []
  for (const row of rows) {
    if (!row || typeof row.distance !== 'number' || !Number.isFinite(row.distance) || row.distance > maxDistance) {
      continue
    }
    hits.push({
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      kind: row.kind,
      distance: row.distance,
      text: row.text,
    })
  }
  return hits
}

// A project holding at most this share of the shared index is ranked by the exact project query alone. The exact query costs about its own rows; the ANN path rescans the whole index in 3 to 5 passes.
export const EXACT_FIRST_MAX_SHARE = 1 / 8

/** Whether `rootDir` holds at most EXACT_FIRST_MAX_SHARE of the shared index, counted without a full scan. */
function projectIsSmallShare(db: SqliteDatabase, rootDir: string): boolean {
  const scope = ownProjectScope('file_path', rootDir)
  const projectRows = (db.prepare(`SELECT count(*) AS n FROM chunks WHERE ${scope.clause}`).get(...scope.params) as { n: number }).n
  // The index is counted only up to the number that would make the share hold, never in full.
  const needed = Math.ceil(projectRows / EXACT_FIRST_MAX_SHARE)
  const indexRows = (db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM chunks LIMIT ?)').get(needed) as { n: number }).n
  return indexRows >= needed
}

/** Search for semantically similar chunks using vector similarity. Embeds the query, over-fetches candidates from chunk_vectors, and re-ranks with verbatim boosting and generated-path penalties before truncating to topK. @param db - SQLite database connection. @param query - Search query string. @param topK - Number of results to return (default: 8). @param modelName - Model to use for embedding (default: bge-small-en-v1.5). @param maxDistance - Distance threshold; results above this are dropped (default: 1.2). @param rootDir - When provided, scope results to chunks whose file_path lives under this project root (see {@link BACKFILL_MULTIPLIER} for how this is enforced against sqlite-vec's partition-less `chunk_vectors` table). `global.db` is a single machine-wide index shared across every project ever indexed (constants.ts), so callers that mean "search the current project" MUST pass this. @returns Array of SearchHit objects, sorted by distance (best first). */
export async function searchSemantic(
  db: SqliteDatabase,
  query: string,
  topK: number = 8,
  modelName: string = DEFAULT_MODEL,
  maxDistance: number = DEFAULT_DISTANCE_THRESHOLD,
  rootDir?: string,
): Promise<SearchHit[]> {
  if (!isAvailable()) {
    // Silent by design, and deliberately not a warning. This function only knows that the vector half is unavailable; whether that leaves the user with nothing depends entirely on what the caller does next, and the sole caller (runSemantic) always runs a BM25 pass alongside this one. The warning that used to live here said "semantic search disabled", which printed directly above real keyword results and was simply false. It now lives in runSemantic, which is the only place that can honestly describe what the user is about to get.
    return []
  }

  if (query.trim().length === 0) {
    return []
  }

  // No chunk_vectors table (sqlite-vec absent) means there is nothing to match against; return no hits before paying the query-embed cost. isAvailable() gates only the model, which is independent of sqlite-vec.
  if (!chunkVectorsTableExists(db)) {
    return []
  }

  // Searching has to check this too, not just indexing: a query vector computed by this stack is only comparable with stored vectors from the same stack, and it is entirely possible to search a database that has not been re-indexed since the stack changed. Returning nothing (and saying why) beats returning neighbours measured against vectors from a different model.
  ensureEmbeddingProvenance(db, modelName)

  // Embed the query. BGE models are asymmetric: only the query side gets the retrieval-instruction prefix (see QUERY_INSTRUCTION_PREFIX) -- document/chunk embedding (the embedTexts call in chunk indexing) must stay unprefixed.
  const queryEmbeddings = await embedTexts([`${QUERY_INSTRUCTION_PREFIX}${query}`], modelName)
  if (queryEmbeddings.length === 0) {
    return []
  }

  const queryVec = queryEmbeddings[0]
  if (!queryVec) {
    return []
  }

  // Over-fetch candidates for re-ranking.
  const overFetchK = Math.min(
    MAX_OVER_FETCH,
    Math.ceil(topK * OVER_FETCH_FACTOR),
  )

  // A small share of the index is answered by the exact project query alone, with no ANN pass to backfill.
  if (rootDir !== undefined && projectIsSmallShare(db, rootDir)) {
    return rerankHits(fetchScopedExactHits(db, queryVec, Math.max(topK, overFetchK), maxDistance, rootDir), query, topK)
  }

  let k = Math.min(overFetchK, VEC_MAX_K)
  let pass = fetchScopedHits(db, queryVec, k, maxDistance, rootDir)
  let hits = pass.hits

  // Backfill: when scoped and the pass didn't surface enough hits, grow k and retry, until the answer is found or the ANN scan runs out of rows. `pass.candidateCount === k` is the only reason to retry: a scan that returned fewer candidates than asked for is exhausted, so a bigger k returns the exact same rows and a retry would cost latency for nothing. See BACKFILL_MULTIPLIER for why this escalates rather than stopping at a fixed candidate ceiling, and VEC_MAX_K for the one ceiling that is not ours to choose.
  if (rootDir !== undefined) {
    const ceiling = Math.min(countStoredVectors(db), VEC_MAX_K)
    while (hits.length < topK && pass.candidateCount === k && k < ceiling) {
      k = Math.min(ceiling, k * BACKFILL_MULTIPLIER)
      pass = fetchScopedHits(db, queryVec, k, maxDistance, rootDir)
      hits = pass.hits
    }
    // The scan is as wide as sqlite-vec allows and still returned a full page of candidates, so there are chunks it never reached and the project's answer may be one of them. Nothing wider exists, so stop asking the index which rows are closest and ask it which rows are this project's -- see fetchScopedExactHits, which reverses the cap and the predicate rather than raising the cap. countStoredVectors counts chunk rows rather than vectors, so it can overstate by the number of chunks not yet embedded; the error is one-sided and costs at most one extra exact pass on a table that turns out to have been within reach, never a missed one.
    if (hits.length < topK && pass.candidateCount === k && k >= ceiling && countStoredVectors(db) > VEC_MAX_K) {
      // Ranked over the same width the scan would have offered, not the over-fetch's: re-ranking scores verbatim overlap and path priority, so handing it a pool of 100 where the scan would have handed it thousands answers the query differently for a reason that has nothing to do with why this branch was taken.
      hits = fetchScopedExactHits(db, queryVec, VEC_MAX_K, maxDistance, rootDir)
    }
  }

  return rerankHits(hits, query, topK)
}

/** Re-rank semantic hits by verbatim-token overlap, a generated-path penalty, and a path-priority multiplier, then truncate to `topK`. Distance is an L2 distance over unit-length vectors (smaller = closer), so lower adjusted score ranks higher: a chunk whose text contains query identifiers is pulled up by a bounded boost; a chunk under a generated/build directory is pushed down additively; a chunk under an archival/superseded path (archive/, plans/, CHANGELOG*, ...) or general docs path is pushed down via `_pathPriorityPenalty` (semantic.archive_weight / semantic.docs_weight) so live source wins ties/near-ties without ever excluding a genuinely much better archival or docs match. Each returned hit keeps its raw `distance` but also gets `adjustedDistance` stamped with the rerank score, so downstream code that resorts hits (e.g. mergeNearbyHits) can preserve this ordering instead of silently reverting to raw-distance order. */
export function rerankHits(hits: SearchHit[], query: string, topK: number): SearchHit[] {
  const queryTokens = _extractQueryTokens(query)
  const scored = hits.map((hit, index) => {
    let boost = 0
    if (queryTokens.size > 0) {
      const hitTokens = _extractQueryTokens(hit.text)
      let matches = 0
      for (const token of queryTokens) {
        if (hitTokens.has(token)) {
          matches++
        }
      }
      boost = Math.min(matches * _VERBATIM_TOKEN_BOOST, _MAX_VERBATIM_BOOST)
    }
    const penalty = _isGeneratedPath(hit.filePath) ? _GENERATED_PATH_PENALTY : 0
    // pathPriority is a similarity-score multiplier in (0, 1] (< 1 = penalty). Distance is the inverse of similarity (smaller = closer), so applying it as a divisor here has the same deprioritizing effect a multiplier would have on a similarity score: a smaller weight divides the distance up (worse rank) without ever excluding the hit.
    const pathPenalty = _pathPriorityPenalty(hit.filePath)
    return { hit, index, adjusted: hit.distance - boost + penalty + pathPenalty }
  })
  scored.sort((a, b) => a.adjusted - b.adjusted || a.index - b.index)
  return scored.slice(0, topK).map((entry) => ({ ...entry.hit, adjustedDistance: entry.adjusted }))
}

// ============================================================================ Internal helpers ============================================================================

/** Extract query tokens (identifiers) for verbatim boosting. @param query - Query string. @returns Normalized set of tokens. */
function _extractQueryTokens(query: string): Set<string> {
  const tokens = new Set<string>()
  const matches = query.matchAll(_TOKEN_RE)
  for (const match of matches) {
    const token = match[0].toLowerCase()
    if (token.length >= _MIN_TOKEN_LEN) {
      tokens.add(token)
    }
  }
  return tokens
}

/** Check if a file path is in a generated/build directory. @param filePath - Relative file path. @returns True if any segment is a known generated directory. */
function _isGeneratedPath(filePath: string): boolean {
  const segments = filePath.split(/[/\\]+/)
  for (const seg of segments) {
    if (_GENERATED_PATH_SEGMENTS.has(seg.toLowerCase())) {
      return true
    }
  }
  return false
}

/** Path-priority similarity multiplier applied before final ranking (rerankHits): archival/ superseded paths (archive/, plans/, CHANGELOG*, *.bak, ...) get semantic.archive_weight; general docs/markdown paths get the milder semantic.docs_weight; live source gets 1 (no change). Values are in (0, 1] -- < 1 pushes a hit down in rank (applied as a divisor against distance, since distance is the inverse of similarity) without ever excluding it, so a genuinely much better archival match can still beat a mediocre source match. Weights are configurable and a weight of 1.0 fully disables that tier's penalty (e.g. for a project with a genuinely live `plans/` directory). @param filePath - Relative or absolute file path of the hit. @returns Similarity multiplier in (0, 1] to apply (as a divisor on distance) to the hit. */
// Returns an ADDITIVE distance penalty in [0, 1), derived from the configured weight. It is deliberately not applied as a divisor: `distance - boost` goes negative whenever a near-verbatim hit scores below _MAX_VERBATIM_BOOST, and dividing a negative number by a weight < 1 makes it *more* negative, so the penalty would silently become a bonus for exactly the strongest matches. Adding matches how _GENERATED_PATH_PENALTY already works here and stays monotone across the whole range.
function _pathPriorityPenalty(filePath: string): number {
  const segments = filePath.split(/[/\\]+/)
  const basename = segments[segments.length - 1] ?? filePath
  const weights = loadConfig().semantic

  const isArchive = _ARCHIVE_FILE_RE.test(basename)
    || segments.some((seg) => _ARCHIVE_PATH_SEGMENTS.has(seg.toLowerCase()))
  if (isArchive) {
    return 1 - weights.archive_weight
  }

  const isDocs = _DOCS_FILE_RE.test(basename)
    || segments.some((seg) => seg.toLowerCase() === _DOCS_DIR_SEGMENT)
  if (isDocs) {
    return 1 - weights.docs_weight
  }

  return 0
}
