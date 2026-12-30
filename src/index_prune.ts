import * as fs from 'node:fs'
import * as os from 'node:os'

import { loadConfig } from './config.js'
import { globalDbPath } from './constants.js'
import { getDb } from './db.js'
import { deleteFileEmbeddings } from './embeddings.js'
import { indexedFileIsGone } from './fingerprint.js'
import { isTooShallowToPrune } from './known_roots.js'
import { deleteFileRows } from './parser.js'
import { isCaseInsensitiveFs } from './path_containment.js'
import { isUnderSystemTemp } from './project.js'
import { pathEqClause, projectScopeClause } from './sql_path.js'
import { foldPath, isUnderBlockedRoot, normalizePath } from './util.js'

type DbHandle = ReturnType<typeof getDb>

// Remove every indexed row (symbols, refs, files), embedding chunk, and transient-read-failure counter for one file. Shared primitive the full reindex prune and any future vanished-file reconciliation both build on. Wrapped in a single transaction (mirroring upsertChunks' pattern in embeddings.ts) so a crash or thrown error between the deletes can never leave orphaned chunks/chunk_vectors rows for a files row that no longer exists -- nothing else ever cleans those up, since pruneDeletedFiles only iterates `SELECT DISTINCT path FROM files`, which the first delete alone (without the second) would already have removed the file from. The index_retries delete lives here rather than in deleteFileRows because parser.ts is one of the sources PARSER_FINGERPRINT digests, so a line added there costs every user a full reparse for a change that alters nothing a parse extracts -- and because a reindex, deleteFileRows' other caller, has already read the file successfully, which clears the counter anyway. Its rows are born on a failed read and cleared on a successful one, so a path still mid-streak when its file is deleted is the one case with no other way out.
export function removeFileFromIndex(db: DbHandle, filePath: string): void {
  const tx = db.transaction(() => {
    deleteFileRows(db, filePath)
    deleteFileEmbeddings(db, filePath)
    db.prepare(`DELETE FROM index_retries WHERE ${pathEqClause('path')}`).run(foldPath(filePath))
    db.prepare(`DELETE FROM index_giveups WHERE ${pathEqClause('path')}`).run(foldPath(filePath))
  })
  // `.immediate()` -- BEGIN IMMEDIATE. The driver issues a plain call as a deferred BEGIN, which takes a read snapshot first and only asks for the write lock at the first writing statement. SQLite refuses that upgrade with SQLITE_BUSY straight away instead of consulting the busy handler, so `busy_timeout` does nothing for it and a concurrent writer fails outright. This database is shared by the worker daemon, the hook processes and the CLI at once, so that is an ordinary situation rather than a rare one. See writeParseResult in parser.ts.
  tx.immediate()
}


function normalizeRootPrefix(rootPrefix: string, preserveRawPrefix = false): string {
  const normalized = preserveRawPrefix ? rootPrefix.replace(/\\/g, '/') : normalizePath(rootPrefix)
  if (normalized === '') return ''
  const driveRoot = normalized.match(/^([a-z]:)\/+$/i)
  if (driveRoot?.[1] !== undefined) return `${driveRoot[1]}/`
  return normalized.replace(/\/+$/, '') || '/'
}

function foldedBounds(rootPrefix: string, preserveRawPrefix = false): { foldedRootPrefix: string; foldedPrefix: string } {
  // Normalize regular roots before folding; the temp-path alias probe can retain a raw forward-slashed root when that spelling is also indexed.
  const normalized = normalizeRootPrefix(rootPrefix, preserveRawPrefix)
  const prefix = normalized.endsWith('/') ? normalized : `${normalized}/`
  return { foldedRootPrefix: foldPath(normalized), foldedPrefix: foldPath(prefix) }
}

export function projectFileScope(rootPrefix: string, preserveRawPrefix = false): {
  clause: string
  root: string
  forwardBounds: [string, string]
  legacyRoot?: string
  legacyBounds?: [string, string]
} {
  const root = normalizeRootPrefix(rootPrefix, preserveRawPrefix)
  const scope = projectScopeClause('path')
  let clause = `(${scope.clause} OR ${pathEqClause('path')})`
  let legacyRoot: string | undefined
  let legacyBounds: [string, string] | undefined
  if (process.platform === 'win32') {
    legacyRoot = root.replace(/\//g, '\\').replace(/\\+$/, '')
    const foldedPrefix = `${legacyRoot}\\`.toLowerCase()
    legacyBounds = [foldedPrefix, `${foldedPrefix.slice(0, -1)}]`]
    clause = `(${scope.clause} OR ${pathEqClause('path')} OR (TG_LOWER(path) >= ? AND TG_LOWER(path) < ?) OR ${pathEqClause('path')})`
  }
  return {
    clause,
    root,
    forwardBounds: scope.params(root),
    ...(legacyRoot === undefined || legacyBounds === undefined ? {} : { legacyRoot, legacyBounds }),
  }
}

// Every indexed path folded under the canonical root or its raw alias, without checking disk existence.
function foldedPathsUnderRoot(rootPrefix: string, dbPath: string, preserveRawPrefix = false): string[] {
  const rawRoot = normalizeRootPrefix(path.resolve(rootPrefix), true)
  const scope = projectFileScope(rootPrefix, preserveRawPrefix)
  const canonicalBounds = foldedBounds(scope.root)
  const rawBounds = foldedBounds(rawRoot, true)
  const rows = getDb(dbPath)
    .prepare(`SELECT path FROM files WHERE ${scope.clause}`)
    .all(
      ...scope.forwardBounds,
      foldPath(scope.root),
      ...(scope.legacyRoot === undefined || scope.legacyBounds === undefined
        ? []
        : [...scope.legacyBounds, foldPath(scope.legacyRoot)]),
    ) as Array<{ path: string }>
  const candidates = new Set([...rows.map((row) => row.path), ...rawPathsUnderRoot(rawRoot, dbPath)])
  return [...candidates].filter((value) => {
    const folded = foldPath(normalizePath(value))
    const rawFolded = foldPath(value.replace(/\\/g, '/'))
    return (
      folded === canonicalBounds.foldedRootPrefix ||
      folded.startsWith(canonicalBounds.foldedPrefix) ||
      rawFolded === rawBounds.foldedRootPrefix ||
      rawFolded.startsWith(rawBounds.foldedPrefix)
    )
  })
}

/** Query a path prefix exactly as spelled, for temp aliases that normalizePath would otherwise erase. */
export function rawPathsUnderRoot(rawPrefix: string, dbPath: string): string[] {
  const rawRoot = rawPrefix.replace(/\/+$/, '') || '/'
  const caseInsensitive = isCaseInsensitiveFs()
  const pathColumn = caseInsensitive ? 'TG_LOWER(path)' : 'path'
  const foldedRoot = foldPath(rawRoot)
  const forwardLower = foldedRoot.endsWith('/') ? foldedRoot : `${foldedRoot}/`
  const forwardUpper = `${forwardLower.slice(0, -1)}0`
  const clauses = [`(${pathColumn} >= ? AND ${pathColumn} < ?)`, `${pathColumn} = ?`]
  const params = [forwardLower, forwardUpper, foldedRoot]
  if (process.platform === 'win32') {
    const backslashRoot = foldPath(rawRoot.replace(/\//g, '\\').replace(/\\+$/, '') || '\\')
    const backslashLower = backslashRoot.endsWith('\\') ? backslashRoot : `${backslashRoot}\\`
    const backslashUpper = `${backslashLower.slice(0, -1)}]`
    clauses.push(`(${pathColumn} >= ? AND ${pathColumn} < ?)`, `${pathColumn} = ?`)
    params.push(backslashLower, backslashUpper, backslashRoot)
  }
  const rows = getDb(dbPath)
    .prepare(`SELECT path FROM files WHERE (${clauses.join(' OR ')})`)
    .all(...params) as Array<{ path: string }>
  return rows.map((row) => row.path)
}

/** Delete the reconcile resume rows (reconcile_cursor, written by reconcile.ts) of every project at or under `rootPrefix`: the scan row keyed by the project root and the deletion-pass row keyed by the root, a NUL and `deletions`. Both name files of a project that is gone from the index, so a surviving row would hand a later project at that path a resume point into a listing it never made. Matched on the project root part of the key by the same fold and prefix rule as the file rows, so a project that merely contains `rootPrefix` keeps its rows. Returns the rows removed. */
export function purgeReconcileCursors(db: DbHandle, rootPrefix: string): number {
  const { foldedRootPrefix, foldedPrefix } = foldedBounds(rootPrefix)
  const nul = String.fromCharCode(0)
  // hex(root), not root: the driver hands a TEXT value back cut at its first NUL, so a deletion-pass key arrives as the bare project root and a WHERE root = ? built from it would match the scan row instead. The hex form carries every byte, and the delete goes by rowid.
  const rows = db.prepare('SELECT rowid AS id, hex(root) AS hexRoot FROM reconcile_cursor').all() as Array<{ id: number; hexRoot: string }>
  let removed = 0
  for (const { id, hexRoot } of rows) {
    const root = Buffer.from(hexRoot, 'hex').toString('utf8')
    const nulAt = root.indexOf(nul)
    const projectRoot = foldPath(normalizePath(nulAt === -1 ? root : root.slice(0, nulAt)))
    if (projectRoot !== foldedRootPrefix && !projectRoot.startsWith(foldedPrefix)) continue
    removed += Number(db.prepare('DELETE FROM reconcile_cursor WHERE rowid = ?').run(id).changes)
  }
  return removed
}

/** Delete the reconcile resume rows of every project that has no `known_roots` row and whose directory is no longer there: the rows a purge that was refused, or a project that left before its root was ever recorded, strands, since no per-root branch of {@link sweepKnownRoots} can reach a root with no row. A project whose directory still stands keeps its rows even without a registry row (its scan would otherwise restart from the top on every pass), and a directory that cannot be statted for any reason other than being absent keeps them too. Bounded by the rows present: one read of the table and one stat per distinct project root. Returns the rows removed. */
export function purgeOrphanedReconcileCursors(db: DbHandle): number {
  const nul = String.fromCharCode(0)
  const known = new Set((db.prepare('SELECT root FROM known_roots').all() as Array<{ root: string }>).map((r) => foldPath(normalizePath(r.root))))
  // hex(root) and a delete by rowid, for the reason purgeReconcileCursors gives.
  const rows = db.prepare('SELECT rowid AS id, hex(root) AS hexRoot FROM reconcile_cursor').all() as Array<{ id: number; hexRoot: string }>
  const verdict = new Map<string, boolean>()
  let removed = 0
  for (const { id, hexRoot } of rows) {
    const key = Buffer.from(hexRoot, 'hex').toString('utf8')
    const nulAt = key.indexOf(nul)
    const projectRoot = nulAt === -1 ? key : key.slice(0, nulAt)
    const folded = foldPath(normalizePath(projectRoot))
    if (known.has(folded)) continue
    let orphan = verdict.get(folded)
    if (orphan === undefined) {
      try {
        const stat = fs.statSync(projectRoot, { throwIfNoEntry: false })
        orphan = stat === undefined || !stat.isDirectory()
      } catch {
        orphan = false
      }
      verdict.set(folded, orphan)
    }
    if (!orphan) continue
    removed += Number(db.prepare('DELETE FROM reconcile_cursor WHERE rowid = ?').run(id).changes)
  }
  return removed
}

// Scan indexed files under rootPrefix and return the absolute paths whose file no longer exists on disk, WITHOUT deleting anything. Shared by pruneDeletedFiles (which deletes them immediately) and sweepKnownRoots' anomaly-ratio guard, which needs the count of what *would* be deleted before committing to the mutating delete.
function findDeletablePaths(rootPrefix: string, dbPath: string): string[] {
  const deletable: string[] = []
  for (const p of foldedPathsUnderRoot(rootPrefix, dbPath)) {
    // Not mere existence: `files` rows are source files, and a path now occupied by a directory (or a symlink to one) means the indexed file is gone even though something answers at that path (see indexedFileIsGone, which also leaves a path it cannot stat alone: it will be re-evaluated the next time pruning runs). Bare existence kept its symbols, references and embedding chunks in the index forever, with no event that could ever clear them.
    if (indexedFileIsGone(p)) deletable.push(p)
  }
  return deletable
}

/** Count indexed file rows under rootPrefix, folded the same way findDeletablePaths matches them. Used by sweepKnownRoots to size its anomaly-ratio guard. */
export function countFilesUnderRoot(rootPrefix: string, dbPath: string = globalDbPath()): number {
  return foldedPathsUnderRoot(rootPrefix, dbPath).length
}

function removeFilesBestEffort(db: DbHandle, paths: string[]): string[] {
  const removed: string[] = []
  for (const p of paths) {
    try {
      removeFileFromIndex(db, p)
      removed.push(p)
    } catch {
      // Best-effort: one file's delete failure must not abort pruning the rest.
    }
  }
  return removed
}

// Same as removeFilesBestEffort, but re-checks disk existence immediately before each delete. findDeletablePaths' scan and this loop's deletes are not one atomic step -- across a large root the gap between "checked, file was gone" and "actually delete the row" can be wide enough for the file to be recreated and reindexed by a concurrent writer (an edit hook, a second worker/CLI invocation, a git checkout) in between. Without this recheck, deleteFileRows deletes unconditionally by path and would wipe that freshly-written row, silently losing the new content. This can only shrink the race window (down to the gap between this statSync and the delete itself), not eliminate it -- true atomicity would need a DB-level guard -- but it closes the far wider window that findDeletablePaths' full-scan-then-delete-all shape otherwise leaves open. Used only where "gone from disk" is the deletion trigger (pruneDeletedFiles, sweepKnownRoots's live-root branch); pruneSystemTempFiles intentionally does NOT use this since its rows are stale regardless of current disk existence.
function removeDeletedFilesBestEffort(db: DbHandle, paths: string[]): string[] {
  // Checked immediately before each delete, one path at a time. Filtering the whole list first and deleting afterwards left the first path's window open across every remaining stat AND every delete -- the full-scan-then-delete-all shape this exists to avoid, just one stage later. Now the window really is the gap between one path's stat and its own delete, as described above.
  const removed: string[] = []
  for (const p of paths) {
    if (!indexedFileIsGone(p)) continue
    try {
      removeFileFromIndex(db, p)
      removed.push(p)
    } catch {
      // Best-effort: one file's delete failure must not abort pruning the rest.
    }
  }
  return removed
}

// Remove index rows for files under rootPrefix that no longer exist on disk. Scoped by absolute-path prefix so the shared global DB never prunes another project's rows, and keeps every file still present on disk. Returns the count pruned.
export function pruneDeletedFiles(rootPrefix: string, dbPath: string = globalDbPath()): number {
  if (isTooShallowToPrune(rootPrefix)) return 0
  const db = getDb(dbPath)
  return removeDeletedFilesBestEffort(db, findDeletablePaths(rootPrefix, dbPath)).length
}

/** Remove every indexed row under a newly excluded root, whether or not the files still exist. `token-goat project exclude <path>` stopped future indexing but left whatever was already indexed exactly where it was, so a directory of credentials excluded after a first index stayed readable through `symbol` indefinitely. Existence-based pruning cannot do this job: the files are still on disk, which is the whole point -- they are excluded, not deleted. Same shape as {@link pruneSystemTempFiles}, whose rows are also stale regardless of what is on disk. Refuses a root shallow enough to span a drive, for the reason {@link isTooShallowToPrune} gives. Returns the paths removed. */
export function pruneBlockedRoot(rootPrefix: string, dbPath: string = globalDbPath(), limit?: number): string[] {
  // The caller is a CLI argument run through path.resolve, so on Windows it arrives with backslashes while every stored path is normalized. foldPath only lowercases, so without this the prefix match silently finds nothing and the command reports a clean purge of zero files.
  const normalized = normalizePath(rootPrefix)
  if (isTooShallowToPrune(normalized)) return []
  const db = getDb(dbPath)
  const found = foldedPathsUnderRoot(normalized, dbPath)
  const removed = removeFilesBestEffort(db, limit === undefined ? found : found.slice(0, limit))
  // Best-effort, like the row removal above: the config is already saved by the caller, so a refusal here must not turn a completed exclude into a thrown error. A cursor row left behind only names files of a project the index no longer holds, and sweepKnownRoots collects it once the project directory is gone.
  try {
    purgeReconcileCursors(db, normalized)
  } catch {
    // Left in place, see above.
  }
  return removed
}

/** The indexed paths {@link pruneBlockedRoot} would remove, without removing them. For a dry run. */
export function findFilesUnderBlockedRoot(rootPrefix: string, dbPath: string = globalDbPath()): string[] {
  const normalized = normalizePath(rootPrefix)
  if (isTooShallowToPrune(normalized)) return []
  return foldedPathsUnderRoot(normalized, dbPath)
}

// Scan all indexed files and return the absolute paths that live under the OS system temp directory (see isUnderSystemTemp's docstring), WITHOUT deleting anything. Unlike findDeletablePaths this isn't scoped to a rootPrefix -- system temp is inherently ephemeral, so any indexed row under it is stale regardless of which scratch checkout produced it. Exported so cmdProject's --dry-run can report what would be pruned before committing.
export function findSystemTempFiles(dbPath: string = globalDbPath()): string[] {
  const tempDir = os.tmpdir()
  const rawTmp = tempDir.replace(/\\/g, '/')
  const normTmp = normalizePath(tempDir)
  const candidates = new Set(foldedPathsUnderRoot(tempDir, dbPath))
  if (normTmp !== rawTmp) {
    for (const p of rawPathsUnderRoot(rawTmp, dbPath)) candidates.add(p)
  }
  return [...candidates].filter((p) => isUnderSystemTemp(p))
}

// Remove index rows for every indexed file under the OS system temp directory -- the retroactive half of the system-temp pollution fix (the prevention half gates hooks_edit.ts's dirty-queue enqueue). Returns the pruned paths.
export function pruneSystemTempFiles(dbPath: string = globalDbPath()): string[] {
  const db = getDb(dbPath)
  return removeFilesBestEffort(db, findSystemTempFiles(dbPath))
}

/** How old a row under the system temp folder must be, in seconds, before the sweep drops it. */
const STALE_TEMP_ROW_AGE_SECONDS = 24 * 60 * 60

/** Most old temp rows one sweep returns: young and protected rows are skipped without counting, so they never hide an old row, and the rest wait for the next sweep. limit: 5000 rows a sweep; revisit-when a sweep leaves old temp rows behind. */
const STALE_TEMP_ROW_SCAN_LIMIT = 5000

/** Indexed paths under the system temp folder whose row is older than a day, leaving out every path under a known project root that is itself under temp (such a project, a test fixture for one, owns its rows) and every row with no index time. Root and path are both compared by {@link isUnderSystemTemp} and the folded root scan, so a temp folder reached through a link (macOS `/var` to `/private/var`) is judged by its real path. */
export function findStaleTempRows(
  dbPath: string,
  knownRoots: readonly string[],
  nowMs: number,
  scanLimit: number = STALE_TEMP_ROW_SCAN_LIMIT,
): string[] {
  const db = getDb(dbPath)
  const cutoffSec = nowMs / 1000 - STALE_TEMP_ROW_AGE_SECONDS
  const protectedPaths = new Set<string>()
  for (const root of knownRoots) {
    if (!isUnderSystemTemp(root)) continue
    for (const p of foldedPathsUnderRoot(root, dbPath)) protectedPaths.add(p)
  }
  const stale: string[] = []
  const select = db.prepare('SELECT indexed_at FROM files WHERE path = ?')
  for (const p of findSystemTempFiles(dbPath)) {
    if (stale.length >= scanLimit) break
    if (protectedPaths.has(p)) continue
    const row = select.get(p) as { indexed_at: number | null } | undefined
    if (row === undefined || row.indexed_at === null || row.indexed_at >= cutoffSec) continue
    stale.push(p)
  }
  return stale
}

/** Every distinct `chunks.file_path` with no matching row in `files`, without deleting anything. Chunks are only ever written after their file's `files` row exists (the worker indexes synchronously first, then fires the embed), so a chunk without a file row is always damage -- a crash between the two deletes in an older, non-transactional `removeFileFromIndex`, a prune racing a lagging embed for a path just deleted, or any other half-applied removal. Such a row is unreachable by every existing prune, because {@link allIndexedPaths} enumerates `SELECT DISTINCT path FROM files`: once the file row is gone, no sweep can even name the path, so {@link pruneDeletedFiles}, {@link pruneBlockedRoot} and {@link pruneSystemTempFiles} all report a clean nothing-to-do while the chunk keeps its text and its vector and keeps being served by `semantic`. Only `reclaim --rebuild`, which wipes the entire index, cleared them. */
export function findOrphanedChunkPaths(dbPath: string = globalDbPath()): string[] {
  return orphanedChunkGroups(getDb(dbPath)).map((g) => g.representative)
}

/** One orphaned file, with every raw `chunks.file_path` spelling that belongs to it. Grouped by folded-and-normalized path rather than by raw spelling for two separate reasons. Reporting: on a case-insensitive filesystem `C:/x.ts` and `c:/x.ts` are one file, and counting both made `project prune` claim two files where it had cleared one. Deletion: {@link deleteFileEmbeddings} folds the spelling it is handed but does not normalize it, so a row written with backslashes and a row written with forward slashes are two different deletes even though they are the same file. Deleting only the representative would leave the other spelling behind, and it would come back as an orphan on every future sweep, forever. */
function orphanedChunkGroups(db: DbHandle): Array<{ representative: string; spellings: string[] }> {
  const known = new Set(
    (db.prepare('SELECT DISTINCT path FROM files').all() as Array<{ path: string }>).map((r) =>
      foldPath(normalizePath(r.path)),
    ),
  )
  const rows = db.prepare('SELECT DISTINCT file_path FROM chunks').all() as Array<{ file_path: string }>
  const byFolded = new Map<string, { representative: string; spellings: string[] }>()
  for (const { file_path: raw } of rows) {
    const folded = foldPath(normalizePath(raw))
    if (known.has(folded)) continue
    const group = byFolded.get(folded)
    if (group === undefined) byFolded.set(folded, { representative: raw, spellings: [raw] })
    else group.spellings.push(raw)
  }
  return [...byFolded.values()]
}

/** Paths with a transient-read-failure counter whose file is no longer on disk (a directory now standing at the path counts, as in {@link indexedFileIsGone}; a path that cannot be statted keeps its counter, since those are the very conditions a retry counter exists for). Exactly the same unreachability as {@link findOrphanedChunkPaths}, arrived at from the other direction. Every path-scoped prune enumerates `SELECT DISTINCT path FROM files`, and the whole point of keeping these counters out of `files` is that a path which has never been indexed has no row there -- so a counter for a file that was never successfully read is invisible to all of them, and its row would outlive the file forever. {@link removeFileFromIndex} covers the other case, a path that was indexed before it started failing. Existence is checked one path at a time and re-checked immediately before each delete, for the reason {@link removeDeletedFilesBestEffort} gives: a counter belongs to a file that exists but cannot be read right now, so deleting on a stale observation would hand a still-locked file a fresh retry budget on every sweep and let the worker hammer it indefinitely. */
export function findDeadRetryPaths(dbPath: string = globalDbPath()): string[] {
  const rows = getDb(dbPath).prepare('SELECT path FROM index_retries').all() as Array<{ path: string }>
  return rows.map((r) => r.path).filter(indexedFileIsGone)
}

/** Delete the retry counters {@link findDeadRetryPaths} finds, re-checking each path's absence immediately before its own delete. Returns the paths cleared. */
export function pruneDeadRetryRows(dbPath: string = globalDbPath()): string[] {
  const db = getDb(dbPath)
  const stmt = db.prepare(`DELETE FROM index_retries WHERE ${pathEqClause('path')}`)
  const giveUpStmt = db.prepare(`DELETE FROM index_giveups WHERE ${pathEqClause('path')}`)
  const removed: string[] = []
  for (const p of findDeadRetryPaths(dbPath)) {
    if (!indexedFileIsGone(p)) continue
    try {
      stmt.run(foldPath(p))
      giveUpStmt.run(foldPath(p))
      removed.push(p)
    } catch {
      // Best-effort, same contract as removeFilesBestEffort: one row's failure must not abort the rest.
    }
  }
  return removed
}

/** Delete the chunks and vectors {@link findOrphanedChunkPaths} finds. Returns the paths cleared. The scan and the deletes run inside one `BEGIN IMMEDIATE` transaction, taking the write lock before reading rather than after. Reading first and deleting after -- the shape {@link removeDeletedFilesBestEffort} is stuck with, because its condition lives on disk where no database lock can cover it -- leaves a window in which another process reindexes a path this one just observed as orphaned, restoring its `files` row and rewriting its chunks, and then this delete wipes the live rows it never looked at. That window is real here: the worker fires embeddings without awaiting them, so a rewrite can land at any moment. This condition lives entirely in the same database as the delete, so unlike the disk case it can simply be made atomic instead of merely narrowed. */
export function pruneOrphanedChunks(dbPath: string = globalDbPath()): string[] {
  const db = getDb(dbPath)
  const removed: string[] = []
  const run = db.transaction(() => {
    for (const group of orphanedChunkGroups(db)) {
      try {
        for (const spelling of group.spellings) deleteFileEmbeddings(db, spelling)
        removed.push(group.representative)
      } catch {
        // Best-effort, same contract as removeFilesBestEffort: one path's failure must not abort the rest. Caught here rather than allowed to propagate, so one bad row cannot roll back every good delete in the batch.
      }
    }
  })
  run.immediate()
  return removed
}

/** Delete vectors whose `chunks` row is gone. Two writers create them, both deliberately: `deleteFileEmbeddings` makes its vector delete conditional on `chunk_vectors` being usable but its chunk delete unconditional, and `purgeDotenvEmbeddings` catches a failed vector delete and clears the chunk row regardless. Both are right to -- leaking a chunk row is worse than leaking a vector, since the chunk row is what every scoped query reads. But the leftover vector is then unreachable by every other sweep in this file and in embeddings.ts: `pruneOrphanedChunks`, `pruneDeletedFiles`, `resetAllEmbeddings` and `resetEmbeddingsForKinds` all take their population from `chunks` or `files` rows, which for an orphan are by definition already deleted. Only a full `reclaimIndex({rebuild: true})` -- which truncates every derived table for every project on the machine -- clears them today. Unreclaimed, they cost twice. They inflate the on-disk `chunk_vectors` size that `doctor` reports without being able to attribute, and every KNN pass spends candidate slots on rows that join to nothing: `fetchScopedHits` drops them silently, so the loss is invisible at every surface. The leak is monotonic and has no ceiling, which is why this runs on the same schedule as the others rather than waiting for a rebuild someone has to ask for. Point-deletes by rowid rather than `rowid IN (subquery)`, for the `xBestIndex` reason `deleteFileEmbeddings` documents: a subquery is opaque to the vec0 planner and degrades to a scan of the whole index. The whole body is wrapped in one try, which is also the usability probe -- an install without sqlite-vec throws `no such table` or `no such module: vec0` on the first statement, and has no vectors to reclaim either way. */
export function pruneOrphanedVectors(dbPath: string = globalDbPath()): number {
  const db = getDb(dbPath)
  try {
    const ids = db
      .prepare('SELECT v.rowid AS id FROM chunk_vectors v LEFT JOIN chunks c ON c.id = v.rowid WHERE c.id IS NULL')
      .pluck()
      .all() as number[]
    if (ids.length === 0) return 0
    const deleteVector = db.prepare('DELETE FROM chunk_vectors WHERE rowid = ?')
    db.transaction(() => {
      for (const id of ids) deleteVector.run(id)
    }).immediate()
    return ids.length
  } catch {
    return 0
  }
}


/** How long a known root must read as unreachable, across consecutive sweeps, before it's treated as genuinely gone (renamed/deleted project) rather than a transient outage (sleeping external disk, disconnected network share, an unmounted drive) -- see sweepKnownRoots. */
export const KNOWN_ROOT_MISSING_GRACE_MS = 7 * 24 * 60 * 60 * 1000

// A live root should only ever lose a handful of files between sweeps under normal churn. If a sweep would delete more than this fraction of a *reachable* root's indexed rows in one pass, that's far more likely to mean a mount point/subdirectory inside the root went offline than that the files were actually deleted -- flag instead of deleting so a human can confirm before the rows are gone for good. Does not apply to a root confirmed gone past the grace period above: full deletion there is the correct, intended outcome.
const ANOMALY_PRUNE_RATIO = 0.5
// Paired with the ratio above so a small project losing e.g. 2 of its 3 files to normal editing churn never gets flagged as an anomaly -- only a genuinely large, suspicious drop does.
const ANOMALY_MIN_COUNT = 20

/** Most file rows one purge call of an excluded folder removes, so the sweep can refresh its heartbeat between batches. */
export const BLOCKED_PURGE_BATCH = 200

export interface KnownRootsSweepResult {
  readonly prunedRows: number
  readonly prunedRoots: readonly string[]
  readonly flaggedRoots: readonly string[]
  /** Paths whose embedding chunks outlived their `files` row -- see {@link findOrphanedChunkPaths}. */
  readonly prunedOrphanChunkPaths: readonly string[]
  /** Vectors whose `chunks` row was already gone -- see {@link pruneOrphanedVectors}. */
  readonly prunedOrphanVectors: number
  /** Paths whose retry counter outlived the file it was counting failures for -- see {@link findDeadRetryPaths}. */
  readonly prunedDeadRetryPaths: readonly string[]
}

/** Remove the rows under one excluded folder, {@link BLOCKED_PURGE_BATCH} at a time, calling `onBatch` after each batch so a long purge keeps the worker's heartbeat fresh. Stops when a batch removes nothing, which covers both an empty folder and a delete that was refused, so a refusal is retried by the next sweep and never spins. A dry run only counts. */
function purgeExcludedFolder(folder: string, dbPath: string, dryRun: boolean, onBatch: (() => void) | undefined): number {
  if (dryRun) return findFilesUnderBlockedRoot(folder, dbPath).length
  let total = 0
  for (;;) {
    const removed = pruneBlockedRoot(folder, dbPath, BLOCKED_PURGE_BATCH).length
    if (removed === 0) return total
    total += removed
    onBatch?.()
  }
}

/** Auto-prune every known project root's dead file rows, safely, on a schedule. Before this, {@link pruneDeletedFiles} only ever ran via the manual `token-goat index [path]` CLI command -- nothing periodic existed, so a shared `global.db` could (and did) accumulate hundreds of dead rows indefinitely with no automatic recovery. This closes that gap while preserving the safety properties manual pruning already had: - A root that's merely unreachable this instant (sleeping external disk, disconnected network share, a drive not yet remounted) is never pruned on first sight -- {@link KNOWN_ROOT_MISSING_GRACE_MS} must elapse across sweeps before it's treated as genuinely gone, at which point every row under it is deleted (correct: the root itself no longer exists) and its {@link recordKnownRoot} tracking row is removed too, so known_roots doesn't accumulate dead entries forever. - A root that IS reachable but would still lose an anomalously large fraction of its rows in one pass ({@link ANOMALY_PRUNE_RATIO} / {@link ANOMALY_MIN_COUNT}) is flagged, not pruned -- that pattern means a mount point/subdirectory inside the root went offline, not that the files were actually deleted, and blindly pruning would wipe real index rows for content that's simply unreachable right now. Called from the worker daemon's existing periodic-sweep loop ({@link runWorkerLoop} in worker.ts) on a long cadence -- see KNOWN_ROOTS_SWEEP_INTERVAL_MS there, and on demand from `token-goat project prune`. Never throws. With `dryRun`, every branch below reaches the same decision and writes nothing: no row is deleted, no grace timestamp is stamped or cleared, and the two orphan passes are skipped because they mutate unconditionally. The result then reports what a real sweep would do. `prunedRows` is a count of rows found deletable rather than of deletes performed, which is the same number the real pass writes except where the recheck-before-delete in {@link removeDeletedFilesBestEffort} catches a file recreated in between -- so it is an upper bound, and the preview says "would" for exactly that reason. */
export function sweepKnownRoots(
  dbPath: string = globalDbPath(),
  opts?: { now?: number; missingGraceMs?: number; dryRun?: boolean; onRoot?: () => void },
): KnownRootsSweepResult {
  const db = getDb(dbPath)
  const now = opts?.now ?? Date.now()
  const graceMs = opts?.missingGraceMs ?? KNOWN_ROOT_MISSING_GRACE_MS
  const dryRun = opts?.dryRun === true
  const blockedRoots = loadConfig().worker.blocked_roots
  const roots = db.prepare('SELECT root, first_missing_ms FROM known_roots').all() as Array<{
    root: string
    first_missing_ms: number | null
  }>

  let prunedRows = 0
  const prunedRoots: string[] = []
  const flaggedRoots: string[] = []

  for (const { root, first_missing_ms: firstMissingMs } of roots) {
    opts?.onRoot?.()
    // Defense in depth: recordKnownRoot never writes a too-shallow root, but a hand-edited or otherwise corrupted known_roots row must still never reach a drive-wide prune.
    if (isTooShallowToPrune(root)) continue

    let reachable: boolean
    try {
      // isDirectory, not mere existence. A project root replaced by a regular file answers existsSync, so the live-root branch below ran against a root whose every indexed child is missing: the anomaly ratio hit 100%, the root was flagged instead of pruned, and it stayed flagged on every later sweep. The rows were then unreachable by any code path -- the missing-root grace that would have pruned them is skipped precisely because the root "exists".
      reachable = fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() === true
    } catch {
      reachable = false
    }

    if (!reachable) {
      if (firstMissingMs === null) {
        if (!dryRun) db.prepare('UPDATE known_roots SET first_missing_ms = ? WHERE root = ?').run(now, root)
        continue
      }
      if (now - firstMissingMs < graceMs) continue
      // Counted, not deleted, under dryRun: findDeletablePaths is pruneDeletedFiles' own read-only half, so the preview and the real pass agree by sharing the scan rather than by restating its rule.
      const count = dryRun ? findDeletablePaths(root, dbPath).length : pruneDeletedFiles(root, dbPath)
      prunedRows += count
      if (count > 0) prunedRoots.push(root)
      // A row that could not be removed keeps the root tracked, so the next sweep retries it; the registry row leaves only once none remain under the root.
      if (!dryRun && countFilesUnderRoot(root, dbPath) === 0) {
        // One transaction, so the known_roots row (the key this branch retries on) and the cursor rows leave together or not at all: a purge that failed after the delete stranded cursor rows no later sweep could find. A refusal (a busy database) rolls both back, and the sweep moves on to the next root; the row is still past its grace, so the next sweep repeats this delete.
        try {
          db.transaction(() => {
            db.prepare('DELETE FROM known_roots WHERE root = ?').run(root)
            purgeReconcileCursors(db, root)
          })()
        } catch {
          // Nothing was deleted, see above.
        }
      }
      continue
    }

    if (firstMissingMs !== null && !dryRun) {
      db.prepare('UPDATE known_roots SET first_missing_ms = NULL WHERE root = ?').run(root)
    }

    // A live root that is excluded needs neither a registry row nor a resume point. `project exclude` purges its rows once and swallows a refusal (pruneBlockedRoot), after which nothing below reaches them: the count check skips a root with no file rows, and the orphan pass skips a root that has a registry row. So the purge is retried here, and the registry row leaves in the same transaction as the cursor rows, once no file row is left either, so a refusal keeps the row this branch retries on. No clock is involved: the exclusion is the fact that ends the root's tracking.
    if (isUnderBlockedRoot(root, blockedRoots)) {
      const leftover = dryRun ? findFilesUnderBlockedRoot(root, dbPath).length : pruneBlockedRoot(root, dbPath).length
      prunedRows += leftover
      if (leftover > 0) prunedRoots.push(root)
      if (!dryRun && findFilesUnderBlockedRoot(root, dbPath).length === 0) {
        try {
          db.transaction(() => {
            db.prepare('DELETE FROM known_roots WHERE root = ?').run(root)
            purgeReconcileCursors(db, root)
          })()
        } catch {
          // Nothing was deleted, see above.
        }
      }
      continue
    }

    // An excluded folder inside this live project can still hold rows: an index run wrote them after the purge, a lock refused the delete, or the folder was added to the setting by hand. Nothing else reaches them, since the project is not itself excluded. Costs nothing when no folder is excluded.
    if (blockedRoots.length > 0) {
      let purgedHere = 0
      for (const excluded of blockedRoots) {
        if (excluded === '' || !isUnderBlockedRoot(excluded, [root])) continue
        purgedHere += purgeExcludedFolder(excluded, dbPath, dryRun, opts?.onRoot)
      }
      prunedRows += purgedHere
      if (purgedHere > 0) prunedRoots.push(root)
    }

    const total = countFilesUnderRoot(root, dbPath)
    if (total === 0) continue
    const deletable = findDeletablePaths(root, dbPath)
    if (deletable.length === 0) continue

    if (deletable.length >= ANOMALY_MIN_COUNT && deletable.length / total > ANOMALY_PRUNE_RATIO) {
      flaggedRoots.push(root)
      continue
    }

    prunedRows += dryRun ? deletable.length : removeDeletedFilesBestEffort(db, deletable).length
    prunedRoots.push(root)
  }

  // Rows of files under the system temp folder that no project under temp owns: a `read` of a scratch copy indexes it on demand and nothing else ever removes it.
  try {
    const staleTemp = findStaleTempRows(dbPath, roots.map((r) => r.root), now)
    prunedRows += dryRun ? staleTemp.length : removeFilesBestEffort(db, staleTemp).length
  } catch {
    // Left for the next sweep.
  }

  // Unscoped for the reason the chunk pass below is: a cursor row with no known_roots row belongs to no root the loop above visited. Best-effort, like the per-root purge, and left out of a dry run since the result carries no count for it.
  if (!dryRun) {
    try {
      purgeOrphanedReconcileCursors(db)
    } catch {
      // Left for the next sweep.
    }
  }

  // Unscoped, like pruneSystemTempFiles: an orphaned chunk has no file row, so it belongs to no known root and no per-root branch above could ever reach it. Runs last so any file row the loop just deleted has already released its chunks through removeFileFromIndex's transaction, leaving only genuinely half-applied leftovers for this pass to clear.
  const prunedOrphanChunkPaths = dryRun ? findOrphanedChunkPaths(dbPath) : pruneOrphanedChunks(dbPath)
  // After the chunk sweep, not before: that pass deletes chunk rows, and any vector it could not delete alongside them becomes an orphan this pass then collects in the same run. No read-only counterpart exists for the vector pass, and inventing one would restate sqlite-vec's own join rather than share it. A preview reports 0 and says so at the call site rather than guessing a number.
  const prunedOrphanVectors = dryRun ? 0 : pruneOrphanedVectors(dbPath)
  // Unscoped for the same reason as the chunk sweep, and for a sharper one: a retry counter's whole purpose is to name a path that has no `files` row, so no per-root branch above could reach it even in principle. Runs after the loop so a path the loop just removed has already had its counter dropped by removeFileFromIndex, leaving only counters for files that were never indexed at all.
  const prunedDeadRetryPaths = dryRun ? findDeadRetryPaths(dbPath) : pruneDeadRetryRows(dbPath)

  return {
    prunedRows,
    prunedRoots,
    flaggedRoots,
    prunedOrphanChunkPaths,
    prunedOrphanVectors,
    prunedDeadRetryPaths,
  }
}


export interface ProjectIndexConsumer {
  root: string
  fileCount: number
}

/** Top project roots by indexed file count in the database. Used by doctor to name the heaviest projects contributing to an oversized global.db. */
export function findTopIndexedProjects(dbPath: string = globalDbPath(), limit = 3): ProjectIndexConsumer[] {
  try {
    const db = getDb(dbPath)
    const hasRoots = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='known_roots'").get()
    if (!hasRoots) return []
    const rawRoots = (db.prepare('SELECT root FROM known_roots').all() as { root: string }[]).map((r) => r.root)
    // Canonicalize through the same normalizePath/foldPath the rest of the pruner uses: a root stored with backslashes or a mixed-case drive must still match the forward-slash `files.path` rows, and case-folding must follow the filesystem, not an unconditional lowercase.
    const seen = new Map<string, string>()
    for (const r of rawRoots) {
      const norm = normalizePath(r).replace(/\/+$/, '')
      const lower = foldPath(norm)
      if (!seen.has(lower)) seen.set(lower, norm)
    }
    const countByRoot = db.prepare(`SELECT count(*) as c FROM files WHERE ${projectFileScope('').clause}`)
    const results: ProjectIndexConsumer[] = []
    for (const root of seen.values()) {
      const scope = projectFileScope(root)
      const count = (
        countByRoot.get(
          ...scope.forwardBounds,
          foldPath(scope.root),
          ...(scope.legacyRoot === undefined || scope.legacyBounds === undefined
            ? []
            : [...scope.legacyBounds, foldPath(scope.legacyRoot)]),
        ) as { c: number }
      ).c
      if (count > 0) results.push({ root, fileCount: count })
    }
    results.sort((a, b) => b.fileCount - a.fileCount || a.root.length - b.root.length)
    // A root nested inside another indexed root is the same tree counted twice; keep the outer one, which already holds the inner files.
    const unique: ProjectIndexConsumer[] = []
    for (const res of results) {
      const isDuplicate = unique.some((u) => {
        const r1 = foldPath(u.root)
        const r2 = foldPath(res.root)
        return r1.startsWith(r2 + '/') || r2.startsWith(r1 + '/')
      })
      if (!isDuplicate) unique.push(res)
      if (unique.length >= limit) break
    }
    return unique.slice(0, limit)
  } catch {
    return []
  }
}


import * as path from 'node:path'
