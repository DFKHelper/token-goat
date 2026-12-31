/** Index-space reclamation (`token-goat reclaim-index`). Recovery path for an index DB that has grown far past a healthy size. Size is not only a disk concern: every write transaction against `global.db` scales with it, and once a write outlasts db.ts's 15s `busy_timeout` the failure surfaces to the user as an unexplained "database is locked" and as multi-second stalls during `token-goat index`. Historically that happened because {@link extractJsonSymbols} stored each minified-JSON key's whole source line — i.e. the whole file — as its `symbols.body`, growing the index quadratically in file size (see MAX_SYMBOL_BODY_CHARS in parser.ts). Two levels, because they address different halves of the problem: - Default: checkpoint the WAL and `VACUUM`. Reclaims pages already freed by deletes. Cheap, non-destructive, but recovers nothing from rows that are still present and still oversized. - `--rebuild`: additionally drop every parsed row (files/symbols/refs/chunks and their vector + FTS mirrors) before vacuuming, so the next index run re-derives them under current parser rules. This is what actually shrinks an index bloated by a since-fixed extractor bug, since the offending rows are re-parsed rather than merely compacted. It is non-destructive in the sense that matters: everything dropped is derived data, recomputable from the source tree. User-authored state (notes, stats, hint history, recall cache) is deliberately left untouched. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { displaySafeText, displaySafeJson } from './paths.js'
import { getDb, writeMarkDirFor } from './db.js'
import { withDbWriteMark } from './db_write_marks.js'
import { globalDbPath } from './constants.js'
import { isWorkerRunning } from './worker_lifecycle.js'
import { countNoun } from './util.js'

/** Outcome of a {@link reclaimIndex} run. */
export interface ReclaimResult {
  /** Size of the DB plus its WAL before the run, in bytes. */
  beforeBytes: number
  /** Size of the DB plus its WAL after the run, in bytes. */
  afterBytes: number
  /** Size of the main DB file alone before the run, in bytes. */
  beforeDbBytes: number
  /** Size of the main DB file alone after the run, in bytes. VACUUM in WAL mode rewrites the whole database through the WAL, so between the vacuum and a successful checkpoint the sidecar briefly holds a second copy. When a reader blocks that checkpoint, {@link afterBytes} counts work in flight rather than space held, and only this figure is comparable with {@link beforeDbBytes}. */
  afterDbBytes: number
  /** Rows dropped, per table. Empty unless `rebuild` was requested. */
  dropped: Record<string, number>
  /** Whether derived rows were dropped (vs. a vacuum-only run). */
  rebuilt: boolean
  /** True when a rebuild left `chunk_vectors` and `chunks` untouched because the vector table is present but sqlite-vec cannot be loaded. */
  vectorsKept?: boolean
  /** Whether embeddings-only rows were dropped. */
  embeddingsOnly?: boolean
  /** True when SQLite declined to truncate the WAL because a reader held it. */
  checkpointBusy: boolean
  /** True when VACUUM could not acquire its exclusive lock and was skipped. Reported rather than thrown, because by the time VACUUM runs the `--rebuild` deletes have already committed: throwing here would abandon a half-finished recovery behind a stack trace, when in fact the expensive and irreversible part succeeded and only the (freely repeatable) space-reclaim step is outstanding. Re-running `reclaim-index` later completes it. */
  vacuumDeferred: boolean
  /** Set when the VACUUM was deferred for want of disk space rather than a lock: the bytes it needed and the bytes free. */
  vacuumShortOfRoom?: { neededBytes: number; freeBytes: number }
}

/** Derived-row tables cleared by a `--rebuild`, in an order that respects reads between them. */
const DERIVED_TABLES = ['chunk_vectors', 'chunks', 'refs', 'symbols', 'files'] as const

/** Bytes on disk for the DB and its sidecar WAL (the WAL can itself be tens of MB). */
export function indexSizeBytes(dbPath: string): number {
  let total = 0
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      total += fs.statSync(p).size
    } catch {
      // Missing WAL (or missing DB on a first run) simply contributes nothing.
    }
  }
  return total
}

/** Pick the before/after pair a run's reclaim figure can honestly be computed from. VACUUM in WAL mode rewrites the whole database through the sidecar, so until a checkpoint folds it back the WAL briefly holds a second copy. When a reader blocks that checkpoint, the DB+WAL total measures work in flight rather than space held, and subtracting it reports a reclaim that is negative: one real run printed "1345.3 MB -> 2494.4 MB (freed -1149.0 MB)" for a vacuum that had in fact taken the database from 1310 MB to 1177 MB. In that case only the main file is comparable across the run, so report that pair and let the checkpoint note explain the rest. Nothing is switched when the checkpoint succeeded: a stale WAL that was folded back really was space held, and the DB+WAL total is the honest measure of it. */
export function comparableSizes(result: ReclaimResult): {
  before: number
  after: number
  freed: number
} {
  const walInFlight = result.checkpointBusy && result.afterBytes > result.beforeBytes
  const before = walInFlight ? result.beforeDbBytes : result.beforeBytes
  const after = walInFlight ? result.afterDbBytes : result.afterBytes
  return { before, after, freed: before - after }
}

/** Bytes on disk for the main DB file alone, excluding the sidecar WAL. */
function dbFileBytes(dbPath: string): number {
  try {
    return fs.statSync(dbPath).size
  } catch {
    return 0
  }
}

/** True when `table` exists in this DB. `chunk_vectors` is absent on installs without sqlite-vec. */
function tableExists(db: ReturnType<typeof getDb>, table: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type IN ('table','view') AND name = ?`)
    .get(table) as { present?: number } | undefined
  return row?.present === 1
}

/** True when `chunk_vectors` exists but SQLite cannot open it for want of its module; any other error is not this case and propagates. */
function vectorTableUnreadable(db: ReturnType<typeof getDb>): boolean {
  if (!tableExists(db, 'chunk_vectors')) return false
  try {
    db.prepare('SELECT count(*) AS c FROM "chunk_vectors"').get()
    return false
  } catch (err) {
    if (/no such module/i.test(err instanceof Error ? err.message : String(err))) return true
    throw err
  }
}

/** Reclaim space in the index DB, optionally rebuilding derived rows first. Returns before/after sizes so the caller can report what was actually recovered rather than asserting success blindly. `waitForReaders: false` makes both checkpoints and the VACUUM answer busy at once instead of waiting out the connection's busy_timeout for a reader or writer to leave, for a caller that asks again on a later cycle (the worker's idle pass); the default waits. */
export function reclaimIndex(dbPath: string, opts: { rebuild?: boolean; embeddingsOnly?: boolean; waitForReaders?: boolean } = {}): ReclaimResult {
  const noWait = opts.waitForReaders === false
  const checkpoint = noWait ? walCheckpointBusyNoWait : walCheckpointBusy
  const rebuild = opts.rebuild === true
  const embeddingsOnly = opts.embeddingsOnly === true
  const beforeBytes = indexSizeBytes(dbPath)
  const beforeDbBytes = dbFileBytes(dbPath)
  const db = getDb(dbPath)
  const dropped: Record<string, number> = {}

  // With the vector table present but its module not loadable (sqlite-vec missing or broken), any statement on it fails and would roll the whole rebuild back; its data cannot be dropped honestly either, so it is left alone along with `chunks`, whose rowids its vectors are keyed by.
  const vectorsKept = (rebuild || embeddingsOnly) && vectorTableUnreadable(db)
  if (vectorsKept && embeddingsOnly) {
    throw new Error('the embeddings cannot be cleared: the chunk_vectors table is present but sqlite-vec cannot be loaded, and nothing else holds them. Fix the sqlite-vec install (`token-goat doctor`) and re-run; no vector was dropped.')
  }
  if (rebuild || embeddingsOnly) {
    const tablesToDrop = embeddingsOnly ? (['chunk_vectors', 'chunks'] as const) : vectorsKept ? DERIVED_TABLES.filter((t) => t !== 'chunk_vectors' && t !== 'chunks') : DERIVED_TABLES
    // One transaction so a failure partway through cannot leave `files` rows claiming a freshness SHA for symbols that were already deleted -- that combination would make the next index run's SHA gate skip the very files whose symbols are gone, silently leaving them unsearchable until each one happens to be edited.
    db.transaction(() => {
      for (const table of tablesToDrop) {
        if (!tableExists(db, table)) continue
        const before = (db.prepare(`SELECT count(*) AS c FROM "${table}"`).get() as { c: number }).c
        db.prepare(`DELETE FROM "${table}"`).run()
        dropped[table] = before
      }
      if (embeddingsOnly && tableExists(db, 'files')) {
        db.prepare('UPDATE files SET embed_sha = NULL').run()
      }
    }).immediate()
    // `.immediate()` -- BEGIN IMMEDIATE. The driver issues a plain call as a deferred BEGIN, which takes a read snapshot first and only asks for the write lock at the first writing statement. SQLite refuses that upgrade with SQLITE_BUSY straight away instead of consulting the busy handler, so `busy_timeout` does nothing for it. This transaction is the worst instance of that shape in the codebase, because it opens with an explicit `SELECT count(*)`: the stale snapshot is taken deliberately, one statement before the first DELETE. Measured against a held write lock, the deferred form failed in 176 ms with "database is locked" while a 15 s busy_timeout was armed, and the immediate form waited and succeeded. The comment further down this file already calls this "the operation most likely to lose a 15s busy_timeout race against an active writer" -- it was losing it without ever entering the race. See writeParseResult in parser.ts. The symbols_fts mirror is content-linked to `symbols` and maintained by AFTER DELETE triggers, so the delete above already removed its entries. Rebuild its internal b-tree anyway: FTS5 leaves tombstones behind on delete, and this is the one moment where compacting them costs nothing extra because a VACUUM follows immediately.
    if (rebuild && tableExists(db, 'symbols_fts')) {
      try {
        db.prepare(`INSERT INTO symbols_fts(symbols_fts) VALUES('rebuild')`).run()
      } catch {
        // A build without FTS5, or an fts table in an unexpected state: the vacuum below is still worth doing, and search degrades rather than failing the whole reclaim.
      }
    }
  }

  // Fold the WAL back into the main DB first. VACUUM rewrites the main file only, so an unchecked WAL (88 MB, in the case that motivated this command) would otherwise survive the vacuum and understate the reclaim. wal_checkpoint returns a busy indicator instead of throwing when a reader blocks truncation, so read it rather than assuming success.
  const checkpointBusy = checkpoint(db)
  // VACUUM cannot run inside a transaction, hence its position outside the block above.
  const vacuum = vacuumOrDefer(db, { noWait })
  const vacuumDeferred = vacuum !== 'done'
  const finalCheckpointBusy = checkpoint(db)
  const checkpointBusyAny = checkpointBusy || finalCheckpointBusy
  if (rebuild && !checkpointBusyAny && !vacuumDeferred) optimizeDbPlanner(db, dbPath)

  return {
    beforeBytes,
    afterBytes: indexSizeBytes(dbPath),
    beforeDbBytes,
    afterDbBytes: dbFileBytes(dbPath),
    dropped,
    rebuilt: rebuild,
    ...(vectorsKept ? { vectorsKept: true } : {}),
    embeddingsOnly,
    checkpointBusy: checkpointBusyAny,
    vacuumDeferred,
    ...(typeof vacuum === 'object' ? { vacuumShortOfRoom: vacuum } : {}),
  }
}

/** Run VACUUM, returning whether it succeeded rather than throwing on lock contention. Deliberately a single attempt. SQLite's own `busy_timeout` (set on the shared connection) already retries internally for its full window, so an extra retry loop here would not add patience -- it would multiply an already-long wait by the attempt count while the user stares at a hung command. What is actually missing is the honest outcome: VACUUM runs *after* the `--rebuild` deletes have committed, so throwing would abandon a successful, irreversible recovery behind a stack trace over its freely-repeatable final step. Only lock contention is absorbed; any other SQLite error is a real fault and rethrows. With `noWait` the VACUUM runs at busy_timeout 0 and is deferred at once on contention, for a caller that asks again on a later cycle. */
function vacuumOrDefer(db: ReturnType<typeof getDb>, opts: { noWait: boolean }): 'done' | 'busy' | { neededBytes: number; freeBytes: number } {
  const short = vacuumRoomShortfall(db)
  if (short !== null) return short
  try {
    const vacuum = (): void => {
      // The connection keeps temporary storage in memory for speed, which would hold the whole rewritten copy in RAM; the copy goes to a file for this statement and the earlier setting returns after it.
      const prior = Number(db.pragma('temp_store', { simple: true }))
      db.pragma('temp_store = FILE')
      try {
        if (opts.noWait) withoutBusyWait(db, () => db.exec('VACUUM'))
        else db.exec('VACUUM')
      } finally {
        db.pragma(`temp_store = ${prior}`)
      }
    }
    // VACUUM is an autocommit statement, so no transaction marks the exclusive lock it holds for as long as it rewrites the file; a database other than global.db is never marked.
    const markDir = writeMarkDirFor(db.name)
    if (markDir === null) vacuum()
    else withDbWriteMark(markDir, 'reclaim', vacuum)
    return 'done'
  } catch (err) {
    const code = (err as { code?: string }).code ?? ''
    // Match both families by prefix. Matching SQLITE_BUSY loosely but SQLITE_LOCKED exactly would swallow SQLITE_BUSY_SNAPSHOT while rethrowing SQLITE_LOCKED_SHAREDCACHE -- an accidental asymmetry, since both extended codes mean the same thing here: someone else holds the lock.
    if (!code.startsWith('SQLITE_BUSY') && !code.startsWith('SQLITE_LOCKED')) throw err
    return 'busy'
  }
}

/** Free bytes for a non-superuser on the volume holding `dir`, or null when the platform cannot say. A folder that does not exist yet is answered by its nearest existing ancestor, the folder it will be created in; only ENOENT walks up, so a file in the path or any other error stays null. The doctor's disk row and the VACUUM room check read it through this one place. */
export function availableDiskBytes(dir: string): number | null {
  const folder = nearestDirectory(dir)
  if (folder === null) return null
  try {
    const stats = fs.statfsSync(folder)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

/** The first of `dir` and its ancestors that exists, or null when that one is not a folder (a file in the path) or none exists. Windows reports a path under a file as ENOENT, so a file found on the way up is refused here rather than read as a volume. */
function nearestDirectory(dir: string): string | null {
  let probe = dir
  for (;;) {
    try {
      return fs.statSync(probe).isDirectory() ? probe : null
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') return null
      const parent = path.dirname(probe)
      if (parent === probe) return null
      probe = parent
    }
  }
}

function volumeOf(dir: string): number | null {
  try {
    return fs.statSync(dir).dev
  } catch {
    return null
  }
}

/** What a VACUUM needs and the disk lacks, or null when there is room or the free space cannot be read: the copy lands in SQLite's temp folder and the rewrite passes through the -wal beside the database, each up to the used pages, and both come out of one volume when the folders share it. */
function vacuumRoomShortfall(db: ReturnType<typeof getDb>): { neededBytes: number; freeBytes: number } | null {
  const used = (Number(db.pragma('page_count', { simple: true })) - Number(db.pragma('freelist_count', { simple: true }))) * Number(db.pragma('page_size', { simple: true }))
  const dbDir = path.dirname(db.name)
  const tmpDir = os.tmpdir()
  const dev = volumeOf(dbDir)
  const checks: Array<[string, number]> = dev !== null && dev === volumeOf(tmpDir) ? [[dbDir, used * 2]] : [[dbDir, used], [tmpDir, used]]
  for (const [dir, neededBytes] of checks) {
    const freeBytes = availableDiskBytes(dir)
    if (freeBytes !== null && freeBytes < neededBytes) return { neededBytes, freeBytes }
  }
  return null
}

/** Run a truncating WAL checkpoint, reporting whether SQLite declined it. `pragma wal_checkpoint(TRUNCATE)` yields `busy = 1` (not an exception) when a concurrent reader prevents truncation. Swallowing that would let the command report a reclaim that silently left the WAL in place. */
export function walCheckpointBusy(db: ReturnType<typeof getDb>): boolean {
  const rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
  return rows[0]?.busy === 1
}

/** {@link walCheckpointBusy} that answers busy at once instead of waiting out the connection's busy_timeout for the reader to leave (15 s on the shared connection), for a caller that retries on a later cycle. The timeout is set to 0 for this one checkpoint and put back in a finally; the driver is synchronous and nothing else runs on this connection in between, so the swap cannot be seen by another statement. */
export function walCheckpointBusyNoWait(db: ReturnType<typeof getDb>): boolean {
  return withoutBusyWait(db, () => walCheckpointBusy(db))
}

/** Run `body` with the connection's busy_timeout at 0, so a lock held elsewhere is refused at once instead of waited for, and put the prior value back in a finally on every path. The driver is synchronous and nothing else runs on this connection in between, so the swap cannot be seen by another statement. */
function withoutBusyWait<T>(db: ReturnType<typeof getDb>, body: () => T): T {
  const priorWaitMs = Number(db.pragma('busy_timeout', { simple: true }))
  db.pragma('busy_timeout = 0')
  try {
    return body()
  } finally {
    db.pragma(`busy_timeout = ${priorWaitMs}`)
  }
}

/** Format a byte count as MB with one decimal, for human-readable reporting. */
export function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** CLI entry point for `token-goat reclaim-index`. */
export function cmdReclaimIndex(opts: {
  rebuild?: boolean
  dbPath?: string
  json?: boolean
  force?: boolean
}): void {
  const dbPath = opts.dbPath ?? globalDbPath()

  // Refuse to run against a DB a live worker daemon is writing to. Nothing here corrupts data under concurrency -- SQLite's own locking holds -- but the reported outcome becomes false: the worker can repopulate rows in the window between the delete transaction committing and VACUUM running, so the command would claim to have dropped derived rows and reclaimed space while a rebuild is already underway underneath it. VACUUM also needs an exclusive lock and is the operation most likely to lose a 15s busy_timeout race against an active writer. --force exists because the pid file can outlive a killed daemon.
  if (opts.force !== true && isWorkerRunning(path.dirname(dbPath))) {
    throw new Error(
      'reclaim-index: the worker daemon is running and writing to this index. ' +
        "Stop it first with `token-goat worker stop`, then re-run. " +
        'Pass --force to proceed anyway (results may be inaccurate if the worker is really live).',
    )
  }

  const result = reclaimIndex(dbPath, { rebuild: opts.rebuild === true })

  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ dbPath, ...result }) + '\n')
    return
  }

  const { before, after, freed } = comparableSizes(result)
  // A negative saving is not a saving with a sign, it is a different outcome, and printing one is worse than printing nothing: a user reads "freed -0.2 MB" as the command having made things worse. It happens on a database that did not exist before the run, where the whole file is growth and there was never anything to reclaim.
  const delta = freed >= 0 ? `freed ${mb(freed)}` : `grew ${mb(-freed)}`
  process.stdout.write(`reclaim-index: ${displaySafeText(dbPath)}\n`)
  process.stdout.write(`  ${mb(before)} -> ${mb(after)} (${delta})\n`)
  if (result.rebuilt) {
    for (const [table, n] of Object.entries(result.dropped)) {
      process.stdout.write(`  dropped ${countNoun(n, 'row')} from ${displaySafeText(table)}\n`)
    }
    // Say this explicitly: after a rebuild the index is intentionally empty, and a user who runs a `symbol`/`read` query before reindexing would otherwise read the empty result as the reclaim having destroyed something.
    process.stdout.write(
      `  derived rows dropped -- run \`token-goat index\` in each project to rebuild them\n`,
    )
  }
  for (const note of reclaimNotes(result, path.basename(dbPath))) process.stdout.write(`  note: ${note}\n`)
}

/** The follow-up notes a reclaim run owes its reader, in the wording `reclaim-index` prints and the doctor's auto-reclaim row reuses, so one outcome is never described two ways. */
export function reclaimNotes(result: ReclaimResult, dbName: string): string[] {
  const notes: string[] = []
  if (result.vectorsKept === true) {
    notes.push('the vector table could not be opened (sqlite-vec is not loadable), so chunk_vectors and chunks were left as they are and no vector was dropped; fix the sqlite-vec install and re-run to clear them')
  }
  if (result.vacuumShortOfRoom !== undefined) {
    notes.push(`VACUUM was skipped: not enough free disk space (needs ${mb(result.vacuumShortOfRoom.neededBytes)}, ${mb(result.vacuumShortOfRoom.freeBytes)} free). Free some space and re-run \`token-goat reclaim-index\``)
  } else if (result.vacuumDeferred) {
    // Not a failure of the run: the deletes committed, only the page-reclaim is outstanding. Naming the follow-up command matters, because the on-disk size will not have moved and that otherwise reads as "the command did nothing".
    notes.push(
      `VACUUM could not get an exclusive lock and was skipped, so on-disk size may be ` +
        `unchanged. The index itself was reclaimed; re-run \`token-goat reclaim-index\` once ` +
        `nothing else is using the database to release the freed pages`,
    )
  }
  if (result.checkpointBusy) {
    notes.push(
      `a concurrent reader blocked WAL truncation, so some space is still held in ` +
        `${dbName}-wal and the freed figure may count the main file only. The next ` +
        `checkpoint releases it`,
    )
  }
  return notes
}
import { optimizeDbPlanner } from './db.js'
