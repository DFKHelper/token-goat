import type { SqliteDatabase } from './sqlite_driver.js'
import { pathEqClause } from './sql_path.js'
import { foldPath } from './util.js'

// The sync half of the embedding store the index writer needs on every path: the vec0 usability probe and the per-file chunk delete. It lives apart from embeddings.ts so the hook bundle, which reaches the index writer but never embeds, does not parse the model runtime to get them.

// Per-connection cache of whether `chunk_vectors` is actually usable (see chunkVectorsTableExists). Keyed on the connection object so it is dropped when the connection is garbage-collected. A connection's vec0 load state is fixed for its lifetime (db.ts loads sqlite-vec once at open), so caching the boolean is safe and avoids re-probing on every embed/prune/search call.
const _chunkVectorsUsable = new WeakMap<SqliteDatabase, boolean>()

// Is the optional sqlite-vec `chunk_vectors` virtual table actually usable on this connection? A plain sqlite_master name probe is not enough: the vec0 table row PERSISTS in sqlite_master once created, but its backing module is registered per-connection by sqlite-vec's runtime load. If global.db was first created while sqlite-vec loaded (so the row exists), then token-goat is reinstalled without the optional native dep (--no-optional, or a native build failure after a Node upgrade), db.ts silently swallows the failed load -- yet the row is still in sqlite_master. A bare name probe would return true, and the next `chunk_vectors` statement would throw "no such module: vec0" at prepare time, aborting whatever transaction it ran in (e.g. removeFileFromIndex, leaking symbols/refs/files rows) and crashing searchSemantic. So probe real usability with a trivial SELECT: it throws "no such table" when the row is absent AND "no such module: vec0" when the row exists but the module did not load, covering both.
export function chunkVectorsTableExists(db: SqliteDatabase): boolean {
  const cached = _chunkVectorsUsable.get(db)
  if (cached !== undefined) {
    return cached
  }
  let usable: boolean
  try {
    db.prepare('SELECT rowid FROM chunk_vectors LIMIT 1').get()
    usable = true
  } catch {
    usable = false
  }
  _chunkVectorsUsable.set(db, usable)
  return usable
}

/** Delete all embeddings for a file. Removes stale entries when a file is modified or deleted. @param db - SQLite database connection. @param filePath - Relative path to the file. */
export function deleteFileEmbeddings(
  db: SqliteDatabase,
  filePath: string,
): void {
  const folded = foldPath(filePath)
  // Skip the vector delete when chunk_vectors is absent (sqlite-vec not installed): the table never exists on such installs, so an unconditional DELETE FROM chunk_vectors throws \"no such table\" and the chunks delete below would never run, leaking the file's chunk rows. The chunks table always exists and must always be cleared. Vectors must go before chunks, since the ids come from chunks.
  if (chunkVectorsTableExists(db)) {
    // Read the ids out and delete them one rowid at a time rather than with a `rowid IN (subquery)`. chunk_vectors is a vec0 virtual table whose xBestIndex only recognises an equality constraint on rowid: a subquery is opaque to it, so it plans `SCAN chunk_vectors` and walks every vector in the whole index -- once per file reindexed. Measured on a 16k-vector index, reindexing 60 files cost 152ms this way versus 23ms as point deletes, and the gap widens linearly as the index grows. Looping also binds one id at a time, so the 32766 SQL-variable limit the subquery was avoiding never comes into play either.
    const ids = db.prepare(`SELECT id FROM chunks WHERE ${pathEqClause('file_path')}`).pluck().all(folded) as number[]
    const deleteVector = db.prepare('DELETE FROM chunk_vectors WHERE rowid = ?')
    for (const id of ids) deleteVector.run(id)
  }
  db.prepare(`DELETE FROM chunks WHERE ${pathEqClause('file_path')}`).run(folded)
  // The record of which build made this file's vectors goes with them; the table exists only once a file has been embedded.
  if (vectorOriginTableExists(db)) db.prepare('DELETE FROM embedding_vector_origin WHERE file_path = ?').run(folded)
}

export function vectorOriginTableExists(db: SqliteDatabase): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embedding_vector_origin'").pluck().get() !== undefined
}
