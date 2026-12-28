/** Who holds global.db's write lock, so a stats write that fails with "database is locked" can name its holders instead of logging `holder=unknown`. A process that is not a hook writes a small marker file (pid, kind, start time) before it takes the write lock and removes it in a finally; a stats write that fails on a lock reads the live markers and appends one bounded line to lock-holders.log. A hook never marks: a hook holds the lock for one insert and sits on the success path of every tool call, so "no live marker" reads as "a hook, or a writer that does not mark". This module sits below the host layer: it reads no Claude Code, Copilot CLI or Codex payload field, so one marker format and one log serve every host. stats.ts imports it and every hook loads stats.ts, so it imports only node builtins, constants.ts, paths.ts, reset.ts and util.ts, all of which the hook path already loads. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { dataDir, dataDirForHome } from './constants.js'
import { displaySafeText } from './paths.js'
import { registerReset } from './reset.js'
import { atomicWriteText, countNoun, ensureDirSync } from './util.js'

/** Directory under the data dir that holds one `<pid>.json` marker per process that is inside a write. */
const MARK_DIR_NAME = 'write-marks'

const MARK_FILE = /^\d+\.json$/

/** The log a failed stats write appends its holders to: one JSON line per failure, `{ts, kind, holders}`. */
export const LOCK_HOLDER_LOG_NAME = 'lock-holders.log'

/** limit: a marker older than this is dropped as stale even when its pid is alive (a pid reused after a crash), so one write transaction that outlives it is attributed to nobody revisit-when: lock-holders.log shows an unmarked holder during a VACUUM or rebuild on a large index. */
export const WRITE_MARK_MAX_AGE_MS = 15 * 60 * 1000

/** Byte bound on lock-holders.log, like WORKER_ERROR_LOG_MAX_BYTES bounds worker-errors.log: a trim keeps the newest half. At about 120 bytes a line it holds several days of a 1,600-failures-a-day lock storm. */
export const LOCK_HOLDER_LOG_MAX_BYTES = 1024 * 1024

/** The holder a failure is counted under when no live marker was found: a hook, or a writer that does not mark. */
export const UNMARKED_HOLDER = 'unmarked (hook or other)'

/** The holder a failure is counted under when the marker directory could not be read, so attribution is unknown rather than absent. */
export const UNREADABLE_HOLDER = 'unknown (markers unreadable)'

const MAX_HOLDERS_PER_LINE = 8
const MAX_LABEL_CHARS = 48

/** After a marker cannot be written (read-only data dir, full disk) marking is skipped for this long, so a broken directory costs one failed syscall a minute and not one per write. */
const MARK_FAILURE_PAUSE_MS = 60 * 1000

/** What a marker file holds. `started` is the epoch millisecond the write began, read just before the marker was written. */
export interface WriteMark {
  pid: number
  kind: string
  started: number
}

let activeDepth = 0
let markingPausedUntil = 0
let processKind = 'cli'
let markRemoveFailures = 0

// Tests call clearModuleCaches() between cases; no long-lived process does (batch_serve, a test harness, is the one runtime caller), so the worker keeps its kind and a pause set by a broken marker directory.
registerReset(() => {
  activeDepth = 0
  markingPausedUntil = 0
  processKind = 'cli'
  markRemoveFailures = 0
})

/** A label that is safe to keep in a marker or a log line: a kind a process names or a marker another process wrote is cut to word characters and bounded. */
function label(raw: unknown): string {
  const clean = String(raw).replace(/[^\w:.@-]/g, '_').slice(0, MAX_LABEL_CHARS)
  return clean === '' ? '_' : clean
}

/** Name this process for the markers it writes when a write does not name its own kind: the worker daemon sets `worker`, everything else stays `cli`. */
export function setProcessWriteKind(kind: string): void {
  processKind = label(kind)
}

function placeMark(dir: string, kind: string): string | null {
  const now = Date.now()
  if (now < markingPausedUntil) return null
  const file = path.join(dir, MARK_DIR_NAME, `${process.pid}.json`)
  const body = JSON.stringify({ pid: process.pid, kind: label(kind), started: now })
  try {
    try {
      fs.writeFileSync(file, body)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      ensureDirSync(path.dirname(file))
      fs.writeFileSync(file, body)
    }
    return file
  } catch {
    // A marker is a diagnostic: failing to write one costs the attribution of this write, never the write.
    markingPausedUntil = now + MARK_FAILURE_PAUSE_MS
    return null
  }
}

function removeMark(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch (e) {
    // ENOENT: swept or gone with its directory. Any other failure is counted; the marker stays to retry.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') markRemoveFailures++
  }
}

/** How many marker files this process failed to remove for a reason other than already gone. */
export function markRemoveFailureCount(): number {
  return markRemoveFailures
}

/** Run `run` with this process's write-intent marker under `dir` (the data directory), written before `run` starts and removed when it returns or throws. `kind` null names the marker after the process (see {@link setProcessWriteKind}). Synchronous bodies only: a promise `run` returns is not awaited, so the marker would come off while its work still ran. A call made inside another joins the outer marker, so the outermost kind is the one recorded and only the outermost touches the disk. A marker that cannot be written or removed is skipped and `run` goes ahead unmarked. */
export function withDbWriteMark<T>(dir: string, kind: string | null, run: () => T): T {
  if (activeDepth > 0) {
    activeDepth++
    try {
      return run()
    } finally {
      activeDepth--
    }
  }
  const file = placeMark(dir, kind ?? processKind)
  activeDepth = 1
  try {
    return run()
  } finally {
    activeDepth = 0
    if (file !== null) removeMark(file)
  }
}

function readMark(file: string): WriteMark | null {
  try {
    // lstat, not stat: a symlink, FIFO or directory named N.json is never opened or followed.
    if (!fs.lstatSync(file).isFile()) return null
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof raw !== 'object' || raw === null) return null
    const { pid, kind, started } = raw as Record<string, unknown>
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
    if (typeof kind !== 'string' || typeof started !== 'number' || !Number.isFinite(started)) return null
    return { pid, kind: label(kind), started }
  } catch {
    // Absent, mid-write or not ours: a marker that cannot be read names nobody.
    return null
  }
}

/** Signal 0 sends nothing and only asks the kernel whether the pid exists; any answer but "no such process" keeps the marker, since an unknown answer is never called dead. */
function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Modification time of `file` in epoch ms, or null when it cannot be stat'd: no age to judge. */
function modifiedAtMs(file: string): number | null {
  try {
    return fs.lstatSync(file).mtimeMs
  } catch {
    return null
  }
}

/** The markers under `dir` whose owner may still be inside a write: those whose pid exists and whose start is within {@link WRITE_MARK_MAX_AGE_MS} of `now`. A marker whose pid is gone is also removed from disk. Null when the marker directory exists and cannot be read, which is not the same as no marker. */
export function liveWriteMarks(dir: string, now: number = Date.now()): WriteMark[] | null {
  const markDir = path.join(dir, MARK_DIR_NAME)
  let names: string[]
  try {
    names = fs.readdirSync(markDir)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
  const live: WriteMark[] = []
  for (const name of names) {
    if (!MARK_FILE.test(name)) continue
    const file = path.join(markDir, name)
    const mark = readMark(file)
    // Unreadable: no owner to name. The explicit scanWriteMarks run removes it once past the age bound.
    if (mark === null) continue
    if (!pidIsLive(mark.pid)) {
      removeMark(file)
      continue
    }
    if (now - mark.started > WRITE_MARK_MAX_AGE_MS) continue
    live.push(mark)
  }
  return live
}

/** Removes unreadable markers past the age bound; returns why the directory is unlistable, else null. */
export function sweepUnreadableMarks(dir: string, now: number): string | null {
  let names: string[]
  try {
    names = fs.readdirSync(path.join(dir, MARK_DIR_NAME))
  } catch (e) {
    // A missing marker directory has nothing to sweep; any other listing failure is reported, never thrown.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    return `${MARK_DIR_NAME} could not be listed: ${e instanceof Error ? e.message : String(e)}`
  }
  for (const name of names) {
    if (!MARK_FILE.test(name)) continue
    const file = path.join(dir, MARK_DIR_NAME, name)
    if (readMark(file) !== null) continue
    const modified = modifiedAtMs(file)
    if (modified !== null && now - modified > WRITE_MARK_MAX_AGE_MS) removeMark(file)
  }
  return null
}

/** What the explicit scan found: an unlistable directory, failed removals, and reused-pid markers dropped. */
export interface MarkScan {
  unreadable_reason: string | null
  remove_failures: number
  reused_stale: number
}

/** Drops a live marker whose pid started after the marker was placed: a reused pid, not its writer. */
function dropReusedMarks(dir: string, startTimeOf: (pid: number) => string | null): number {
  const markDir = path.join(dir, MARK_DIR_NAME)
  let names: string[]
  try {
    names = fs.readdirSync(markDir)
  } catch {
    // The listing failure is reported by sweepUnreadableMarks in the same scan, so nothing is lost here.
    return 0
  }
  let reused = 0
  for (const name of names) {
    if (!MARK_FILE.test(name)) continue
    const file = path.join(markDir, name)
    const mark = readMark(file)
    if (mark === null || !pidIsLive(mark.pid)) continue
    // An unknown start time parses to NaN, so the marker is kept rather than judged reused.
    const startMs = Date.parse(startTimeOf(mark.pid) ?? '')
    if (Number.isFinite(startMs) && startMs > mark.started) {
      removeMark(file)
      reused++
    }
  }
  return reused
}

/** The explicit scan the stats CLI runs before it reports holders; statusline, hint and hook never call it. */
export function scanWriteMarks(
  homeDir: string | undefined,
  startTimeOf: (pid: number) => string | null,
  now: number = Date.now(),
): MarkScan {
  const dir = homeDir ? dataDirForHome(homeDir) : dataDir()
  const unreadable_reason = sweepUnreadableMarks(dir, now)
  const reused_stale = dropReusedMarks(dir, startTimeOf)
  return { unreadable_reason, remove_failures: markRemoveFailureCount(), reused_stale }
}

/** Did SQLite refuse because another connection holds the lock? The same prefix test index_reclaim.ts applies, so SQLITE_BUSY_SNAPSHOT and SQLITE_LOCKED_SHAREDCACHE count. */
export function isLockContention(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
}

const TRIMMED_MARKER_TEXT = '"trimmed":true'

/** Append `entry` to the log at `file`; past {@link LOCK_HOLDER_LOG_MAX_BYTES} rewrite it as a trim marker, its newest whole lines (half the bound) and the entry, so it never grows without bound, the newest line survives, and the reader knows its count is a floor. */
function appendCapped(file: string, entry: string, now: number): void {
  const entryBytes = Buffer.byteLength(entry)
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    // No log yet: a plain append creates it.
  }
  if (size + entryBytes <= LOCK_HOLDER_LOG_MAX_BYTES) {
    fs.appendFileSync(file, entry)
    return
  }
  const marker = `${JSON.stringify({ ts: now, trimmed: true })}\n`
  keepNewestHalf(file, LOCK_HOLDER_LOG_MAX_BYTES, marker, entry, (l) => l.includes(TRIMMED_MARKER_TEXT))
}

/** Rewrite `file` as `marker`, its newest whole lines that fit in half of `maxBytes` with the marker and `entry`, then `entry`; a line `isMarker` names (an earlier marker) is dropped. Reads only the tail it keeps. */
export function keepNewestHalf(file: string, maxBytes: number, marker: string, entry: string, isMarker: (line: string) => boolean): void {
  const budget = Math.max(0, Math.floor(maxBytes / 2) - Buffer.byteLength(marker) - Buffer.byteLength(entry))
  const size = fs.statSync(file).size
  const start = Math.max(0, size - budget)
  const buf = Buffer.alloc(size - start)
  const fd = fs.openSync(file, 'r')
  let read: number
  try {
    read = fs.readSync(fd, buf, 0, buf.length, start)
  } finally {
    fs.closeSync(fd)
  }
  let tail = buf.subarray(0, read)
  // A window that starts mid-file starts mid-line: drop that fragment so every kept line is whole.
  if (start > 0) {
    const firstBreak = tail.indexOf(0x0a)
    tail = firstBreak === -1 ? tail.subarray(tail.length) : tail.subarray(firstBreak + 1)
  }
  const kept = tail.toString('utf8').split('\n').filter((l) => l.length > 0 && !isMarker(l))
  atomicWriteText(file, marker + kept.map((l) => `${l}\n`).join('') + entry)
}

/** Append one line to lock-holders.log under `dir` naming the stat kind whose write a lock refused and the kinds of every live marker at that moment (a list of none means unmarked). Never throws. recordStat samples its calls at most once per kind per second, so the counts a report reads are a sample for those callers. */
export function recordLockHolders(dir: string, failingKind: string, now: number = Date.now()): void {
  try {
    const marks = liveWriteMarks(dir, now)
    const holders = marks === null ? [UNREADABLE_HOLDER] : [...new Set(marks.map((m) => m.kind))].sort().slice(0, MAX_HOLDERS_PER_LINE)
    appendCapped(path.join(dir, LOCK_HOLDER_LOG_NAME), `${JSON.stringify({ ts: now, kind: label(failingKind), holders })}\n`, now)
  } catch {
    // The sink for a lost stat has nowhere further to go: a failure to write this line is dropped.
  }
}

/** What lock-holders.log says about the failed stats writes in a window: how many, and how many named each holder. */
export interface LockHolderSummary {
  /** Failed stats writes logged in the window; null when the log exists and could not be read. */
  failures: number | null
  /** Failures that named each holder kind. A failure with several live markers counts once for each, so the values can sum past `failures`; a failure with none counts under {@link UNMARKED_HOLDER}. */
  by_holder: Record<string, number>
  /** True when the log was trimmed to stay under its bound, so older failures in the window may be missing from `failures`. */
  count_is_lower_bound: boolean
  /** Why the log could not be read, or null. */
  unreadable_reason: string | null
}

/** Read lock-holders.log back for the last `windowDays` days (0 = all of it). Null when the log is absent or holds no failure in the window, so a report prints nothing then; a log that exists and cannot be read is reported as such, never as absent. */
export function readLockHolderSummary(homeDir: string | undefined, windowDays: number, now: number = Date.now()): LockHolderSummary | null {
  const dir = homeDir ? dataDirForHome(homeDir) : dataDir()
  const file = path.join(dir, LOCK_HOLDER_LOG_NAME)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { failures: null, by_holder: {}, count_is_lower_bound: false, unreadable_reason: `${LOCK_HOLDER_LOG_NAME} exists but could not be read: ${e instanceof Error ? e.message : String(e)}` }
  }
  const since = windowDays > 0 ? now - windowDays * 24 * 60 * 60 * 1000 : 0
  const byHolder: Record<string, number> = {}
  let failures = 0
  let trimmed = false
  for (const line of raw.split('\n')) {
    if (line === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      // A line torn by a crash mid-append names no failure.
      continue
    }
    if (typeof row !== 'object' || row === null) continue
    const { ts, trimmed: isTrim, holders } = row as Record<string, unknown>
    if (isTrim === true) {
      // A trim drops only lines older than itself, so one made before the window opened cost the window nothing.
      if (typeof ts !== 'number' || ts >= since) trimmed = true
      continue
    }
    if (typeof ts !== 'number' || ts < since || !Array.isArray(holders)) continue
    failures++
    const names = holders.filter((h): h is string => typeof h === 'string').map((h) => (h === UNREADABLE_HOLDER ? h : label(h)))
    for (const name of names.length === 0 ? [UNMARKED_HOLDER] : new Set(names)) byHolder[name] = (byHolder[name] ?? 0) + 1
  }
  if (failures === 0) return null
  return { failures, by_holder: byHolder, count_is_lower_bound: trimmed, unreadable_reason: null }
}

/** The one line a stats surface prints for {@link readLockHolderSummary}, holders most frequent first. */
export function lockHoldersLine(summary: LockHolderSummary, windowDays: number): string {
  if (summary.failures === null) return displaySafeText(`Stats write lock holders unknown: ${summary.unreadable_reason ?? LOCK_HOLDER_LOG_NAME}`)
  const span = windowDays > 0 ? `last ${countNoun(windowDays, 'day')}` : 'all logged'
  const ranked = Object.entries(summary.by_holder).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const floor = summary.count_is_lower_bound ? 'at least ' : ''
  return `Stats write lock holders (${span}, ${floor}${countNoun(summary.failures, 'failed write')}): ${ranked.map(([name, n]) => `${name} ${n}`).join(', ')}`
}
