/** The dirty queue: the append-only file under `{dataDir}/queue/` that hooks and the CLI write changed paths into and the worker drains. Holds the path, the line format, the reader and the producers' append. Kept apart from worker.ts so a hook that only enqueues never loads the drain. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { normalizePath } from './paths.js'
import { findProject } from './project.js'
import { ensureDirSync, foldPath } from './util.js'

/** limit: an append that leaves the live queue past 1 MiB (about 15000 typical paths) compacts it; revisit-when: a drain regularly falls behind that many paths. */
export const DIRTY_QUEUE_MAX_BYTES = 1024 * 1024

/** The cap this process compacts at; only tests change `bytes`, to run the cap, the drain and the sweep over a few files instead of tens of thousands. */
export const dirtyQueueCap = { bytes: DIRTY_QUEUE_MAX_BYTES }

/** Absolute path to the dirty queue file for `dir`. */
export function dirtyQueuePathFor(dir: string): string {
  return path.join(dir, 'queue', 'dirty.txt')
}

/** True when `value` resolves under /dev/shm on Linux, following links where the path exists. */
function isUnderDevShm(value: string): boolean {
  if (process.platform !== 'linux') return false
  const absolute = path.resolve(value)
  let resolved = absolute
  try {
    resolved = fs.realpathSync(absolute)
  } catch {
    try {
      resolved = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute))
    } catch {
      // Keep the resolved spelling when the target and its parent do not exist yet.
    }
  }
  return resolved === '/dev/shm' || resolved.startsWith('/dev/shm/')
}

/** True when a /dev/shm path would join a persistent queue, where the worker can never index it. Shared by the producers and the worker's stale-embed walk, so both drop the same rows. */
export function isDroppedFromQueue(filePath: string, queueDir: string): boolean {
  return isUnderDevShm(filePath) && !isUnderDevShm(queueDir)
}

/** Marks a queue line whose path could not survive the plain one-path-per-line format. A raw line is an absolute normalized path, which always begins with a slash or a drive letter, so a leading `!` cannot collide with one. The decoder also requires what follows to parse as a JSON string, so a hand-written or legacy line that happens to start with `!` is left alone rather than discarded. */
const ENCODED_LINE_MARKER = '!'

/** Render one path as a queue line. Almost every path is written as itself: that keeps the file byte-identical to what earlier builds produced, which matters because a queue left behind by an older build is read by this one. Only a path the format genuinely cannot hold is encoded -- one containing a line break, which would become two entries, or one whose first or last character is whitespace, which the reader's trim would quietly turn into a different path. */
export function encodeDirtyQueueLine(absPath: string): string {
  const needsEncoding = /[\r\n]/.test(absPath) || absPath !== absPath.trim()
  return needsEncoding ? ENCODED_LINE_MARKER + JSON.stringify(absPath) : absPath
}

/** Undo {@link encodeDirtyQueueLine}, leaving anything that is not a well-formed encoded line as it is. */
function decodeDirtyQueueLine(line: string): string {
  if (!line.startsWith(ENCODED_LINE_MARKER)) return line
  try {
    const decoded: unknown = JSON.parse(line.slice(ENCODED_LINE_MARKER.length))
    return typeof decoded === 'string' ? decoded : line
  } catch {
    return line
  }
}

/** Parse and deduplicate dirty queue lines. Used by both getDirtyPathsFor and the rename-to-claim drain logic, so every reader of the queue (the informational pre-compact snapshot through hooks_index.getDirtyPaths, doctor's pending count) dedupes on the same case-folded key as the real reindex drain rather than an exact-string match that missed case-variant duplicates on Windows/macOS. */
export function parseDirtyQueueLines(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of raw.split('\n')) {
    const trimmed = decodeDirtyQueueLine(line.trim())
    if (trimmed === '') continue
    // On case-insensitive filesystems (Windows/macOS), deduplicate by case-folded form so "C:\Projects\file.ts" and "c:\projects\file.ts" are recognized as the same entry. normalizePath only lowercases the drive letter, so we fold the entire normalized path for dedup.
    const dedupeKey = dirtyQueueKey(trimmed)
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push(trimmed)
  }
  return out
}

/** Read every queued dirty path for `dir`, deduplicated, in insertion order. Parameterised on the data dir so the detached worker (which may run with a different cwd) reads the same file; `hooks_index.getDirtyPaths` is this for the default data dir. Returns `[]` when the queue file is absent. */
export function getDirtyPathsFor(dir: string): string[] {
  let raw: string
  try {
    raw = fs.readFileSync(dirtyQueuePathFor(dir), 'utf8')
  } catch {
    return []
  }
  return parseDirtyQueueLines(raw)
}

/** The key the queue dedupes on: the normalized path, case-folded. */
export function dirtyQueueKey(absPath: string): string {
  return foldPath(normalizePath(absPath))
}

/** Every path already waiting for `dir`'s drain: the live queue plus each `.draining` file not yet cleared. */
export function pendingDirtyPathKeys(dir: string): Set<string> {
  const queuePath = dirtyQueuePathFor(dir)
  const keys = new Set<string>()
  for (const file of [queuePath, ...listDrainingFiles(queuePath)]) {
    // An unreadable file counts as nothing pending, so the sweep appends as it did before this check.
    let raw: string
    try {
      raw = readDirtyQueueText(file)
    } catch {
      continue
    }
    for (const p of parseDirtyQueueLines(raw)) keys.add(dirtyQueueKey(p))
  }
  return keys
}

/** Every live draining-recovery file for `queuePath`: the primary `.draining` name and its `.alt-*` fallbacks. */
export function listDrainingFiles(queuePath: string): string[] {
  const dir = path.dirname(queuePath)
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  return liveDrainingNames(entries, path.basename(queuePath)).map((name) => path.join(dir, name))
}

/** The live draining-recovery names among `entries` for a queue file named `queueBase`, sorted. */
function liveDrainingNames(entries: string[], queueBase: string): string[] {
  const base = `${queueBase}.draining`
  return entries
    .filter((name) => name === base || (name.startsWith(`${base}.alt-`) && !name.includes('.corrupt-')))
    .sort()
}

/** The two reads the strict queue reader makes; a test passes one that fails. */
export interface DirtyQueueReadIo {
  readText: (file: string) => string
  readDir: (dir: string) => string[]
}

/** The one text read of a queue file, shared by the sweep and the strict reader's default. */
function readDirtyQueueText(file: string): string {
  return fs.readFileSync(file, 'utf8')
}

const nodeDirtyQueueIo: DirtyQueueReadIo = {
  readText: (file) => readDirtyQueueText(file),
  readDir: (dir) => fs.readdirSync(dir),
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/** Strict read of dir's pending dirty paths: a missing file is empty, any other read error throws. */
export function readPendingDirtyPathsStrict(dir: string, io: DirtyQueueReadIo = nodeDirtyQueueIo): string[] {
  const queuePath = dirtyQueuePathFor(dir)
  const queueDir = path.dirname(queuePath)
  let names: string[]
  try {
    names = io.readDir(queueDir)
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }
  const files = [queuePath, ...liveDrainingNames(names, path.basename(queuePath)).map((name) => path.join(queueDir, name))]
  const paths: string[] = []
  for (const file of files) {
    let raw: string
    try {
      raw = io.readText(file)
    } catch (err) {
      if (isEnoent(err)) continue
      throw err
    }
    for (const p of parseDirtyQueueLines(raw)) paths.push(p)
  }
  return paths
}

/** Guard against a torn last line left by a previous crashed write: if the queue file already exists and does not end in a newline, the next append has to start with one so the partial line never merges with the appended path into a single garbage entry. Answers that question from the file's size and its final byte alone. Reading the whole file to look at one byte made every append cost the length of the queue, so enqueueing N paths read 1 + 2 + ... + N lines -- quadratic on a queue that routinely reaches four figures at session start. */
function dirtyQueueLeadingNewline(queuePath: string): string {
  return inspectQueueTail(queuePath).lead
}

/** The leading newline an append needs and the file's size, from the one stat the guard already makes. A missing file answers an empty lead and size 0. */
function inspectQueueTail(queuePath: string): { lead: string; size: number } {
  let fd: number | undefined
  try {
    const size = fs.statSync(queuePath).size
    if (size === 0) return { lead: '', size }
    fd = fs.openSync(queuePath, 'r')
    const tail = Buffer.allocUnsafe(1)
    fs.readSync(fd, tail, 0, 1, size - 1)
    return { lead: tail[0] === 0x0a ? '' : '\n', size }
  } catch {
    // File doesn't exist yet (first append) -- nothing to guard against.
    return { lead: '', size: 0 }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Nothing to do about a failed close of a read-only handle.
      }
    }
  }
}

/** Append `data` to `queuePath` and report whether the file written is still the one at that path afterwards. Compared by inode alone: some Windows Node versions report a device number of 0 from a path stat and the volume serial from a descriptor stat of the same file. */
function appendToLiveQueue(queuePath: string, data: string): boolean {
  const fd = fs.openSync(queuePath, 'a')
  try {
    fs.writeFileSync(fd, data)
    return fs.statSync(queuePath, { bigint: true, throwIfNoEntry: false })?.ino === fs.fstatSync(fd, { bigint: true }).ino
  } finally {
    fs.closeSync(fd)
  }
}

/** Render `absPaths` as queue lines, each terminated by a newline. */
function renderDirtyQueueLines(absPaths: readonly string[]): string {
  return absPaths.map((p) => `${encodeDirtyQueueLine(p)}\n`).join('')
}

/** Append `absPaths` to the queue-format file at `filePath`, creating it if absent, behind the same torn-line guard the live queue uses. For a file only its writer appends to, such as the worker's per-cycle requeue sidecar, so there is no claim to race and no inode check. Throws when the file cannot be written. */
export function appendDirtyQueueFile(filePath: string, absPaths: readonly string[]): void {
  if (absPaths.length === 0) return
  fs.appendFileSync(filePath, `${dirtyQueueLeadingNewline(filePath)}${renderDirtyQueueLines(absPaths)}`)
}

/** Append every path in `absPaths` to the dirty queue under `dir`, one path per line, in one filesystem append, and report whether they reached the live queue. Throws when the `queue/` directory or the file cannot be written. Creates both on first use. Uses append mode so concurrent producers accumulate; a trailing newline terminates each entry so {@link parseDirtyQueueLines} can split cleanly. The torn-line guard is consulted once for the whole batch, which is correct because the batch is written as a single append: only the first line of it can ever meet a partial line. The worker claims the queue by renaming it, and a handle opened before that rename still writes into the renamed file, which the worker deletes once it has read it a last time. A write landing after that read went out with the delete. So each append checks, after writing, that the file it wrote is still the one named `dirty.txt`, and writes again if a claim took it: from that point on the path is in a file the worker has yet to claim. A duplicate costs the drain one unchanged-sha skip. Every producer appends through here, the hooks and CLI through hooks_index.ts::appendDirtyPaths and the worker's own requeues through worker.ts::appendToDirtyQueue. */
export function appendDirtyQueuePaths(dir: string, absPaths: readonly string[]): boolean {
  if (absPaths.length === 0) return true
  return appendToClaimableFile(dirtyQueuePathFor(dir), renderDirtyQueueLines(absPaths), (size) => compactDirtyQueue(dir, size))
}

/** Append `body` to the claimable queue-directory file at `queuePath`, creating the directory and the file on first use, and write again when a claim renamed the file under the write; see {@link appendDirtyQueuePaths} for why. When `compact` is given and the file ends up past {@link DIRTY_QUEUE_MAX_BYTES}, runs it after the write; the size comes from the stat the torn-line guard makes, so the normal path costs no extra call. Throws when the directory or file cannot be written; `compact` never changes the result. */
function appendToClaimableFile(queuePath: string, body: string, compact?: (size: number) => void): boolean {
  const queueDir = path.dirname(queuePath)
  try {
    ensureDirSync(queueDir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.existsSync(queueDir)) throw e
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const tail = inspectQueueTail(queuePath)
    if (!appendToLiveQueue(queuePath, `${tail.lead}${body}`)) continue
    const size = tail.size + tail.lead.length + Buffer.byteLength(body)
    if (compact !== undefined && size > dirtyQueueCap.bytes) {
      try {
        compact(size)
      } catch {
        // Best effort: the claimed file a failed compaction leaves is recovered by the drain, so no path is lost.
      }
    }
    return true
  }
  return false
}

/** Shrink the live queue under `dir` once it is past {@link DIRTY_QUEUE_MAX_BYTES}. Claims it by renaming it to a `.draining.alt-compact-*` name, the drain's own claim, so a writer racing the rename follows appendToLiveQueue's inode check into the fresh file, and a crash or a failed step leaves the claimed file for the drain's crash recovery: no path is lost. Repeated paths are dropped; when the distinct paths are still past the cap, the paths of the biggest projects are replaced by one reconcile request each (the worker sweeps the project against the index) until the rest is at most half the cap. Paths of no project, of a project without git, or of one the sweep would not accept stay queued. Reads the file once, only on the rare append that crosses the cap, and not again until the queue has grown by half the cap past the size a compaction that could not shrink it left (a marker file records that size). Throws on a failed write; the claimed file remains after a throw and after an append that did not reach the live queue. */
function compactDirtyQueue(dir: string, size: number): void {
  const queuePath = dirtyQueuePathFor(dir)
  const marker = compactedSizePathFor(dir)
  const left = readCompactedSize(marker)
  if (left !== null && size >= left && size < left + dirtyQueueCap.bytes / 2) return
  const claimed = `${queuePath}.draining.alt-compact-${process.pid}-${Date.now()}`
  try {
    fs.renameSync(queuePath, claimed)
  } catch {
    return
  }
  let raw: string
  try {
    raw = fs.readFileSync(claimed, 'utf8')
  } catch {
    // Gone means a drain recovered and processed it already; unreadable is left for the drain.
    return
  }
  const distinct = parseDirtyQueueLines(raw)
  const keep = replaceOversizedProjects(dir, distinct)
  let landed = keep.length === 0 || appendToClaimableFile(queuePath, renderDirtyQueueLines(keep))
  const recheck = fs.readFileSync(claimed, 'utf8')
  if (recheck !== raw) {
    const extra = parseDirtyQueueLines(recheck.startsWith(raw) ? recheck.slice(raw.length) : recheck)
    if (extra.length > 0 && !appendToClaimableFile(queuePath, renderDirtyQueueLines(extra))) landed = false
  }
  if (!landed) return
  fs.rmSync(claimed, { force: true })
  recordCompactedSize(marker, queuePath)
}

/** Absolute path to the marker holding the live queue's size after the last compaction that left it past the cap, a sibling of the queue like the reconcile file. */
function compactedSizePathFor(dir: string): string {
  return path.join(dir, 'queue', 'dirty.compacted-size')
}

/** The size the last compaction left the queue at, or null when there is no marker or it is unreadable. */
function readCompactedSize(marker: string): number | null {
  try {
    const n = Number.parseInt(fs.readFileSync(marker, 'utf8'), 10)
    return Number.isFinite(n) && n >= 0 ? n : null
  } catch {
    return null
  }
}

/** Remember the size a compaction left the queue at when it is still past the cap (nothing more could shrink it), so appends compact again only after it grows by half the cap; drop the marker when the queue fits. Best effort: a failed write only costs a compaction per append. */
function recordCompactedSize(marker: string, queuePath: string): void {
  try {
    const size = fs.statSync(queuePath, { throwIfNoEntry: false })?.size ?? 0
    if (size > dirtyQueueCap.bytes) fs.writeFileSync(marker, String(size))
    else fs.rmSync(marker, { force: true })
  } catch {
    // Best effort, see above.
  }
}

/** Whether the sweep will accept a reconcile request for the project at `root` under data directory `dir`. */
type ReconcileRootAcceptor = (dir: string, root: string) => boolean

// Without the worker's check (a hook process never loads the index database) a repository counts as accepted: a git root is the only kind the sweep resolves.
const gitRootOnly: ReconcileRootAcceptor = (_dir, root) => findProject(root)?.marker === '.git'
let acceptsReconcileRoot: ReconcileRootAcceptor = gitRootOnly

/** Replace the default root check with the sweep's own (reconcile_requests.ts registers it as it loads): a request the sweep would drop must not stand in for paths. */
export function setReconcileRootAcceptor(accept: ReconcileRootAcceptor | null): void {
  acceptsReconcileRoot = accept ?? gitRootOnly
}

/** The paths of `distinct` that stay in the queue: all of them while they fit in half the cap. Otherwise the projects the sweep accepts, biggest first, are each recorded as a reconcile request until the rest fits, and a replaced project keeps as many of its paths as the remaining budget holds, so every compaction leaves the drain work and the sweep queues the rest. Paths of no project, and of a root the sweep would drop, all stay, even past the budget. */
function replaceOversizedProjects(dir: string, distinct: string[]): string[] {
  const budget = dirtyQueueCap.bytes / 2
  const sizeOf = (p: string): number => Buffer.byteLength(encodeDirtyQueueLine(p)) + 1
  let total = distinct.reduce((n, p) => n + sizeOf(p), 0)
  if (total <= budget) return distinct
  const rootOf = new Map<string, string | null>()
  const roots: string[] = []
  const bytesByRoot = new Map<string, number>()
  const pathRoot = new Map<string, string>()
  for (const p of distinct) {
    const dirName = path.dirname(p)
    let root = rootOf.get(dirName)
    if (root === undefined) {
      const folded = foldPath(normalizePath(dirName))
      root = roots.find((r) => folded === foldPath(normalizePath(r)) || folded.startsWith(`${foldPath(normalizePath(r))}/`)) ?? findProject(dirName)?.root ?? null
      if (root !== null && !roots.includes(root)) roots.push(root)
      rootOf.set(dirName, root)
    }
    if (root === null) continue
    pathRoot.set(p, root)
    bytesByRoot.set(root, (bytesByRoot.get(root) ?? 0) + sizeOf(p))
  }
  const replaced = new Set<string>()
  for (const [root, bytes] of [...bytesByRoot].sort((a, b) => b[1] - a[1])) {
    if (total <= budget) break
    if (!acceptsReconcileRoot(dir, root) || !appendReconcileRequest(dir, root)) continue
    replaced.add(root)
    total -= bytes
  }
  let slack = Math.max(0, budget - total)
  return distinct.filter((p) => {
    if (!replaced.has(pathRoot.get(p) ?? '')) return true
    const size = sizeOf(p)
    if (size > slack) return false
    slack -= size
    return true
  })
}

/** Absolute path to the reconcile-request file for `dir`: a sibling of the dirty queue, not lines in it, because every other reader of dirty.txt (the pre-compact snapshot, doctor's pending count, the drain's per-path batch) takes each line to be a file path. */
export function reconcileRequestPathFor(dir: string): string {
  return path.join(dir, 'queue', 'reconcile.txt')
}

/** Record that the project containing `projectDir` must be swept against the index by the worker (reconcileProject): one JSON-string line in the reconcile-request file, which the worker claims by rename as it claims the dirty queue. Used when a hook knew files changed but could not learn which. Returns whether the request reached the live file; throws when it cannot be written. */
export function appendReconcileRequest(dir: string, projectDir: string): boolean {
  return appendToClaimableFile(reconcileRequestPathFor(dir), `${JSON.stringify(projectDir)}\n`)
}

/** The project directories named by the lines of a reconcile-request file, in order, each once; a line that is not a JSON string is skipped. Deduplicated on the case-folded normalized spelling, the key the dirty queue dedupes on. */
export function parseReconcileRequests(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let dir: unknown
    try {
      dir = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof dir !== 'string' || dir === '') continue
    const key = foldPath(normalizePath(dir))
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}
