/** Finding, starting and stopping the background worker daemon: its pid and stamp files, the drain heartbeat that proves it is alive, its error log, and the detached spawn. Kept apart from worker.ts, which holds the drain itself, so a hook that only checks the daemon is alive never loads the indexer. */

import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { configEnvDigest } from './config.js'
import { buildMustAvoidDefaultFolder, dataDir } from './constants.js'
import { keepNewestHalf, liveWriteMarks } from './db_write_marks.js'
import { envBool } from './env.js'
import { withEnvProxyEnabled } from './env_proxy.js'
import type { Identity } from './kill_verdict.js'
import { PARSER_FINGERPRINT } from './parser_fingerprint.js'
import { displaySafeText } from './paths.js'
import { applyIndexingPriorityTo } from './process_priority.js'
import { redactSecrets } from './secret_redact.js'
import { type CommandLineQuery, hasInstallIdToken, installIdArgs, isResidentCommand, isResidentOfInstall, lineReaderAsQuery, ownsInstallId, PROCESS_QUERY_TIMEOUT_MS, queryProcessCommandLine, readInstallId, sameDataDir, terminateProcessTree, withResidentHeapCap, withoutHookDeadline, withoutOwnerToken } from './resident_process.js'
import type { RetireReport } from './stray_residents.js'
import { atomicWriteText, ensureDirSync, extractErrorMessage, withFileLock } from './util.js'

/** Options shared by the in-thread and detached worker entry points. */
export interface WorkerOptions {
  /** Poll interval between drains, in milliseconds. Default 2000. */
  readonly pollIntervalMs?: number
  /** Data directory override (defaults to {@link dataDir}). */
  readonly dataDir?: string
}

const DEFAULT_POLL_INTERVAL_MS = 2000

/** A positive integer from the environment variable `name`, else `fallback`; anything else is ignored. */
export function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name] ?? ''
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** Resolve the poll interval a worker should use: an explicit caller-supplied value first, then a positive-integer `TG_WORKER_POLL_MS`, then the default. Anything else in the env var (empty, non-numeric, zero, negative) is ignored rather than trusted. Shared by {@link startDetachedWorker} and worker.ts::runDetachedWorkerDaemon so the two ends agree on what a valid interval is: the parent can never forward a value the child would reject and silently swap for the default. The parent used to skip the env entirely and hardcode the default into the child's environment, which made `TG_WORKER_POLL_MS` a no-op on the normal `worker start` path even though the daemon itself reads it. */
export function resolvePollIntervalMs(explicit?: number): number {
  if (explicit !== undefined) return explicit
  return positiveIntEnv('TG_WORKER_POLL_MS', DEFAULT_POLL_INTERVAL_MS)
}

/** How old the drain-heartbeat marker (see drainHeartbeatPathFor) may get before hasFreshWorkerHeartbeat stops counting the pid it names as a running worker: 30x the 2 s default poll interval, a generous margin against a slow cycle on a large repo. */
const WORKER_HEARTBEAT_STALE_MS = 60_000

const WORKER_HEARTBEAT_REFRESH_MS = 5_000
export const MAX_WORKER_STATE_BYTES = 64 * 1024

/** How long after its pid file is written a daemon that has not yet written a heartbeat still counts as a live worker: the window in which it is spawned, lowered in priority and not yet through its first cycle. Also the time a running daemon allows its own pid file to be missing, or to name another process, before it retires (see worker.ts::runWorkerLoop). */
export const WORKER_STARTUP_GRACE_MS = 10_000

const heartbeatWriteTimes = new Map<string, number>()

/** Absolute path to the drain-heartbeat marker for `dir`, touched at the end of every `drainOnce` cycle (whether or not anything was processed) so a doctor check can distinguish "worker process alive" from "worker actually still draining" -- a deadlocked or wedged loop keeps its pid alive without ever reaching the touch below. */
export function drainHeartbeatPathFor(dir: string): string {
  return path.join(dir, 'queue', 'drain-heartbeat')
}

/** Rewrite the drain heartbeat with this process's pid. Written through a temp file and a rename rather than in place: `writeFileSync` truncates before it writes, and a reader in another process landing in that window read an empty file, so hasFreshWorkerHeartbeat reported a live worker as dead. */
export function writeDrainHeartbeat(dir: string, force = false): void {
  const now = Date.now()
  if (!force && now - (heartbeatWriteTimes.get(dir) ?? 0) < WORKER_HEARTBEAT_REFRESH_MS) return
  try {
    atomicWriteText(drainHeartbeatPathFor(dir), `${process.pid}\n`)
    heartbeatWriteTimes.set(dir, now)
  } catch {
    // Best-effort liveness signal; failed heartbeat writes must not stop indexing.
  }
}

function hasFreshWorkerHeartbeat(dir: string, pid: number): boolean {
  try {
    const heartbeatPath = drainHeartbeatPathFor(dir)
    if (fs.readFileSync(heartbeatPath, 'utf8').trim() !== String(pid)) return false
    if (Date.now() - fs.statSync(heartbeatPath).mtimeMs <= WORKER_HEARTBEAT_STALE_MS) return true
  } catch {
    return false
  }
  return holdsLiveReclaimMark(dir, pid)
}

// The idle VACUUM blocks the event loop and writes no heartbeat, so a live `reclaim` mark naming this same pid stands in for it until the mark's own age limit (WRITE_MARK_MAX_AGE_MS); any other kind, another pid or an older mark gives no lease, and a daemon stuck past the limit is replaced.
function holdsLiveReclaimMark(dir: string, pid: number): boolean {
  const marks = liveWriteMarks(dir)
  return marks !== null && marks.some((m) => m.pid === pid && m.kind === 'reclaim')
}

/** Where the pid file stands against the startup grace: written less than the grace ago ('within', strict), older ('elapsed'), or not readable at all ('no-file'). */
type StartupGrace = 'within' | 'elapsed' | 'no-file'

function startupGraceOf(dir: string): StartupGrace {
  try {
    return Date.now() - fs.statSync(workerPidPath(dir)).mtimeMs < WORKER_STARTUP_GRACE_MS ? 'within' : 'elapsed'
  } catch {
    return 'no-file'
  }
}

/** What backs the pid a pid file names: nothing named ('none'), a process that is gone ('dead'), a live pid with a fresh heartbeat naming it ('heartbeat'), a live pid with no heartbeat yet inside the startup grace ('grace'), or a live pid with neither proof ('unproven', maybe a reused number). */
type WorkerLease = 'none' | 'dead' | 'heartbeat' | 'grace' | 'unproven'

/** Which proofs count: 'heartbeat-only' is the status question (no grace), 'with-grace' is the claim and stop question. */
type LeaseProofs = 'heartbeat-only' | 'with-grace'

function judgeWorkerLease(dir: string, pid: number | null, proofs: LeaseProofs): WorkerLease {
  if (pid === null) return 'none'
  if (!pidAlive(pid)) return 'dead'
  if (hasFreshWorkerHeartbeat(dir, pid)) return 'heartbeat'
  switch (proofs) {
    case 'heartbeat-only':
      return 'unproven'
    case 'with-grace': {
      const grace = startupGraceOf(dir)
      switch (grace) {
        case 'within':
          return 'grace'
        case 'elapsed':
        case 'no-file':
          return 'unproven'
        default:
          return assertNever(grace)
      }
    }
    default:
      return assertNever(proofs)
  }
}

function assertNever(value: never): never {
  throw new Error(`unhandled worker lease state: ${String(value)}`)
}

/** Absolute path to the worker pid file for `dir`. */
export function workerPidPath(dir: string = dataDir()): string {
  return path.join(dir, 'worker.pid')
}

/** Absolute path to the sibling file recording which on-disk bundle the running daemon was spawned from -- a separate file rather than a second line in worker.pid so an older token-goat reading the pid file with a strict `/^\d+$/` check keeps working unchanged. */
export function workerStampPath(dir: string = dataDir()): string {
  return path.join(dir, 'worker.stamp')
}

/** Absolute path to the file recording the settings variables the running daemon was started with. */
export function workerEnvStampPath(dir: string = dataDir()): string {
  return path.join(dir, 'worker.env.json')
}

/** What a worker records about the settings variables it was started under: whether offline mode was on, and a digest per variable that was set. Values are never stored in readable form. */
interface WorkerEnvRecord {
  offline: boolean
  vars: Record<string, string>
}

/** The environment record of the worker behind `dir`, or null when there is none, it is unreadable or it has another shape (a worker from an older build): all of those mean unknown, never different. */
function readWorkerEnvRecord(dir: string): WorkerEnvRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(workerEnvStampPath(dir), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const { offline, vars } = parsed as { offline?: unknown; vars?: unknown }
    if (typeof offline !== 'boolean' || typeof vars !== 'object' || vars === null) return null
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(vars)) {
      if (typeof v !== 'string') return null
      clean[k] = v
    }
    return { offline, vars: clean }
  } catch {
    return null
  }
}

/** The names of settings variables whose value differs between the running daemon and this process, sorted, or null when the daemon's own record is missing or unreadable. */
export function describeWorkerEnvDrift(dir: string = dataDir()): string[] | null {
  const record = readWorkerEnvRecord(dir)
  if (record === null) return null
  const mine = configEnvDigest()
  const names = new Set([...Object.keys(record.vars), ...Object.keys(mine)])
  return [...names].filter((k) => record.vars[k] !== mine[k]).sort()
}

/** A sentence naming the settings variables the running worker started with a different value for, or an empty string when none differs or the worker's record is unknown. Names only, never values. */
export function workerEnvDriftNote(dir: string = dataDir()): string {
  const names = describeWorkerEnvDrift(dir)
  if (names === null || names.length === 0) return ''
  return `the worker keeps the settings it was started with, and these differ in this process: ${names.join(', ')}`
}

/** True when offline mode is on for this process and the worker's record says it started with it off: the one difference that restarts a worker, because a worker that can still download breaks the promise offline mode makes. Any other difference, the reverse direction included, only gets named, so two terminals with different settings never take turns restarting one worker. */
function workerLacksOfflineMode(dir: string): boolean {
  if (!envBool('TOKEN_GOAT_OFFLINE', false)) return false
  const record = readWorkerEnvRecord(dir)
  return record !== null && !record.offline
}

export interface WorkerCooldown {
  readonly reason: string
  readonly untilMs: number
}

/** Absolute path to the persistent worker auto-heal cooldown for `dir`. */
export function workerCooldownPath(dir: string): string {
  return path.join(dir, 'worker-cooldown.json')
}

/** Read an active cooldown; malformed or unreadable state throws so callers can fail closed. */
export function readWorkerCooldown(dir: string, nowMs = Date.now()): WorkerCooldown | null {
  if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite')
  let parsed: unknown
  try {
    parsed = JSON.parse(readBoundedWorkerStateText(workerCooldownPath(dir))) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('worker cooldown must be an object')
  const record = parsed as { reason?: unknown; untilMs?: unknown }
  if (typeof record.reason !== 'string' || record.reason.trim() === '' || !Number.isSafeInteger(record.untilMs)) {
    throw new Error('worker cooldown fields are invalid')
  }
  const cooldown = { reason: record.reason, untilMs: record.untilMs as number }
  return cooldown.untilMs > nowMs ? cooldown : null
}

/** The longest pause the worker itself writes (the lock-storm backoff cap and the RSS and CPU cooldowns are each 30 s); a damaged cooldown file is treated as a pause of this length from its modification time. */
export const WORKER_LONGEST_PAUSE_MS = 30_000

/** The damaged cooldown file for `dir` and when its stand-in pause ends, or null when the file is absent or reads fine. A modification time further ahead of `nowMs` than that pause tells no age, so its pause is over: counting it as now would renew the pause at every look. */
export function damagedWorkerCooldown(dir: string, nowMs = Date.now()): { readonly path: string; readonly untilMs: number } | null {
  const file = workerCooldownPath(dir)
  try {
    readWorkerCooldown(dir, nowMs)
    return null
  } catch {
    // Unreadable or malformed: judged by its age below.
  }
  try {
    const { mtimeMs } = fs.statSync(file)
    return { path: file, untilMs: mtimeMs > nowMs + WORKER_LONGEST_PAUSE_MS ? nowMs : mtimeMs + WORKER_LONGEST_PAUSE_MS }
  } catch {
    return null
  }
}

/** Persist a reasoned worker auto-heal cooldown atomically. */
export function writeWorkerCooldown(dir: string, reason: string, backoffMs: number, nowMs = Date.now()): void {
  if (reason.trim() === '') throw new TypeError('reason must not be empty')
  if (!Number.isSafeInteger(backoffMs) || backoffMs <= 0 || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(nowMs + backoffMs)) {
    throw new RangeError('cooldown timestamps must be safe positive integers')
  }
  ensureDirSync(dir)
  atomicWriteText(workerCooldownPath(dir), `${JSON.stringify({ reason, untilMs: nowMs + backoffMs })}\n`)
  // The pause is read before the 5-minute liveness throttle, so dropping that marker lets the first check after the pause run at once.
  try {
    clearWorkerHealthCheckMarker(dir)
  } catch {
    // A marker that stays only delays the next check by its own window; the pause itself is written.
  }
}

/** Remove the persistent worker auto-heal cooldown for `dir`. */
export function clearWorkerCooldown(dir: string): void {
  fs.rmSync(workerCooldownPath(dir), { force: true })
}

/** Absolute path to the worker's incremental-index error log for `dir`. Appended to (never truncated) whenever worker.ts::makeIndexer's default callback swallows a per-file indexing failure. This is the only place such a failure is ever discoverable: the detached worker process spawned by {@link startDetachedWorker} runs with `stdio: 'ignore'`, so anything the worker process writes to stdout/stderr is silently discarded. */
export function workerErrorLogPath(dir: string): string {
  return path.join(dir, 'worker-errors.log')
}

/** Flatten `line` to exactly one physical line, ending in exactly one newline. Every caller builds its line by interpolating two values a repository controls: the path of the file that failed, and the error message, which for a parse failure quotes the file's own bytes. A newline in either one forges log entries, so a line that reads like a token-goat diagnostic can be written by naming a file after one. Escaping rather than stripping keeps the log honest about what the name was, and routing through displaySafeText covers the markers as well as the control characters -- escaping only the newline left `[tg]` and `[token-goat` intact, which is the half of the threat this comment describes. Nothing in src/ reads this file back today: an earlier version of this comment claimed `doctor` and `bridges-status` did, and they only tell the user where to look. It is written for a person reading it directly, which is a weaker exposure than a parsed one but not a reason to forge entries into it. */
export function oneLogLine(line: string): string {
  // displaySafeText covers both halves at once: the control characters this escaped by hand, and the `[tg]`/`[token-goat` markers the docstring above states the threat for but the hand-rolled escape never touched.
  return displaySafeText(line.replace(/[\n\r]+$/, '')) + '\n'
}

/** Cap on worker-errors.log at every writer; enforced by rotateWorkerErrorLog. */
export const WORKER_ERROR_LOG_MAX_BYTES = 5 * 1024 * 1024

const ERROR_LOG_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /
/** The last entry this process wrote to a log, and the file's size right after it. */
interface ErrorLogFold {
  head: string
  message: string
  count: number
  lineStart: number
  size: number
}

// limit: a run folds only within one process revisit-when: two processes append to one error log
const errorLogFolds = new Map<string, ErrorLogFold>()

function logSize(logPath: string): number {
  return fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0
}

const ROTATED_LINE = / worker-errors\.log rotated \(exceeded /

/** Keep the newest half of the log behind one marker line when `incomingBytes` more would pass the cap; the sweep passes none. */
export function rotateWorkerErrorLog(logPath: string, incomingBytes = 0): void {
  if (logSize(logPath) + incomingBytes <= WORKER_ERROR_LOG_MAX_BYTES) return
  errorLogFolds.delete(logPath)
  const marker = `${new Date().toISOString()} worker-errors.log rotated (exceeded ${WORKER_ERROR_LOG_MAX_BYTES} bytes)\n`
  keepNewestHalf(logPath, WORKER_ERROR_LOG_MAX_BYTES, marker, '', (l) => ROTATED_LINE.test(l))
}

/** Clip an entry to half the cap on a UTF-8 boundary, so a rotation leaves room for it. */
function boundErrorLogEntry(entry: string): string {
  const limit = WORKER_ERROR_LOG_MAX_BYTES / 2
  if (Buffer.byteLength(entry) <= limit) return entry
  const bytes = Buffer.from(entry)
  let end = limit - 1
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1
  }
  return `${bytes.subarray(0, end).toString('utf8')}\n`
}

/** A fold is safe only while the file is still the size this process left after its last write. */
function foldableTail(logPath: string, fold: ErrorLogFold): boolean {
  return logSize(logPath) === fold.size
}

/** Write one oneLogLine entry: fold a repeat of the last line, else rotate if needed, then append. */
function writeWorkerErrorLine(logPath: string, oneLine: string): void {
  const entry = boundErrorLogEntry(oneLine)
  const body = entry.slice(0, -1)
  const message = body.replace(ERROR_LOG_STAMP, '')
  const fold = errorLogFolds.get(logPath)
  if (fold !== undefined && fold.message === message && foldableTail(logPath, fold)) {
    const folded = `${fold.head} (repeated ${fold.count + 1} times)\n`
    const foldedSize = fold.lineStart + Buffer.byteLength(folded)
    if (foldedSize <= WORKER_ERROR_LOG_MAX_BYTES) {
      fs.truncateSync(logPath, fold.lineStart)
      fs.appendFileSync(logPath, folded)
      const next = { ...fold, count: fold.count + 1, size: foldedSize }
      errorLogFolds.set(logPath, next)
      return
    }
  }
  const bytes = Buffer.byteLength(entry)
  rotateWorkerErrorLog(logPath, bytes)
  const lineStart = logSize(logPath)
  fs.appendFileSync(logPath, entry)
  const size = lineStart + bytes
  errorLogFolds.set(logPath, { head: body, message, count: 1, lineStart, size })
}

/** Append one failure line to the error log for `dir`, with any secret in it masked: every writer of this log passes here, and the lines carry git's and a child's own words, which repeat remote addresses and tokens. Best-effort: a failure to write the log itself must not throw back out of the indexer's own catch handler. */
export function appendWorkerErrorLog(dir: string, line: string): void {
  try {
    writeWorkerErrorLine(workerErrorLogPath(dir), oneLogLine(redactSecrets(line).text))
  } catch {
    // best-effort: nothing more we can do if even the log write itself fails.
  }
}

/** Is `pid` a live process? Uses signal 0 (probe) — no signal is delivered. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // ESRCH = no such process; EPERM = exists but not ours (still alive).
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Removes the pid file only while it names this process, so a retiring daemon spares a successor's claim. */
export function removeOwnWorkerPidFile(dir: string): void {
  if (readPidFile(dir) !== process.pid) return
  fs.rmSync(workerPidPath(dir), { force: true })
}

function readWorkerFileText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8')
}

function readBoundedWorkerStateText(filePath: string): string {
  const stat = fs.statSync(filePath)
  if (stat.size > MAX_WORKER_STATE_BYTES) throw new RangeError(`worker state file exceeds ${MAX_WORKER_STATE_BYTES} bytes`)
  const fd = fs.openSync(filePath, 'r')
  try {
    if (fs.fstatSync(fd).size > MAX_WORKER_STATE_BYTES) {
      throw new RangeError(`worker state file exceeds ${MAX_WORKER_STATE_BYTES} bytes`)
    }
    const buffer = Buffer.allocUnsafe(MAX_WORKER_STATE_BYTES + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const count = fs.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (count === 0) break
      bytesRead += count
    }
    if (bytesRead > MAX_WORKER_STATE_BYTES) {
      throw new RangeError(`worker state file exceeds ${MAX_WORKER_STATE_BYTES} bytes`)
    }
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

/** Read the pid recorded in the worker pid file, or null when absent/malformed. */
export function readPidFile(dir: string): number | null {
  try {
    const raw = readWorkerFileText(workerPidPath(dir)).trim()
    if (!/^\d+$/.test(raw)) return null
    return parseInt(raw, 10)
  } catch {
    return null
  }
}

function knownRootsSweepStampPath(dir: string): string {
  return path.join(dir, 'queue', 'known-roots-sweep.json')
}

/** When the last known-roots sweep ran, from the stamp on disk, so a daemon that ends after 30 idle minutes does not make the next one sweep again. 0 (never run) when the stamp is missing or unreadable, and when it names a time after `nowMs`: a clock moved back must not hold the sweep off until that time. */
export function readKnownRootsSweepMs(dir: string, nowMs: number = Date.now()): number {
  return readStampMs(knownRootsSweepStampPath(dir), nowMs)
}

function readStampMs(stampPath: string, nowMs: number): number {
  try {
    const parsed: unknown = JSON.parse(readBoundedWorkerStateText(stampPath))
    const last = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['lastMs'] : undefined
    return typeof last === 'number' && Number.isFinite(last) && last > 0 && last <= nowMs ? last : 0
  } catch {
    return 0
  }
}

/** Record that a known-roots sweep ran at `nowMs`; best effort, since a stamp that is not saved only brings the sweep back sooner. */
export function writeKnownRootsSweepMs(dir: string, nowMs: number = Date.now()): void {
  writeStampMs(knownRootsSweepStampPath(dir), nowMs)
}

function writeStampMs(stampPath: string, nowMs: number): void {
  try {
    atomicWriteText(stampPath, JSON.stringify({ lastMs: nowMs }))
  } catch {
    // Best effort, as above.
  }
}

function idleVacuumStampPath(dir: string): string {
  return path.join(dir, 'queue', 'idle-vacuum.json')
}

/** When the worker's idle rewrite of global.db last finished or failed, from the stamp on disk, so a worker that restarts often does not rewrite after each start. 0 when the stamp is missing, unreadable or names a time after `nowMs`. */
export function readIdleVacuumMs(dir: string, nowMs: number = Date.now()): number {
  return readStampMs(idleVacuumStampPath(dir), nowMs)
}

/** Record the time of an idle rewrite that finished or failed; best effort, since a stamp that is not saved only brings the next try sooner. */
export function writeIdleVacuumMs(dir: string, nowMs: number = Date.now()): void {
  writeStampMs(idleVacuumStampPath(dir), nowMs)
}

/** What the queue knows about a file that was being indexed when a daemon died: how many dead daemons left it in flight for this content, whether it is now set aside, and how many drains skipped it. */
export interface SetAsideEntry {
  sha: string
  strikes: number
  setAside: boolean
  skipped: number
  /** The parser build this entry was written under; another build, or none (an older entry), tries the file once more. */
  fingerprint?: string
}

/** Dead daemons that must leave the same file in flight, for the same content, before it is set aside: one death may be the user's stop or a shutdown, a second is the file. */
export const SET_ASIDE_AFTER_STRIKES = 2

function inFlightPath(dir: string): string {
  return path.join(dir, 'queue', 'in-flight.json')
}

function setAsidePath(dir: string): string {
  return path.join(dir, 'queue', 'set-aside.json')
}

/** The set-aside table, keyed by absolute path; empty when the file is missing, unreadable or the wrong shape. */
export function readSetAside(dir: string): Record<string, SetAsideEntry> {
  const out: Record<string, SetAsideEntry> = {}
  try {
    const parsed: unknown = JSON.parse(readBoundedWorkerStateText(setAsidePath(dir)))
    if (typeof parsed !== 'object' || parsed === null) return out
    for (const [file, raw] of Object.entries(parsed)) {
      const e = raw as Partial<SetAsideEntry> | null
      if (e === null || typeof e !== 'object' || typeof e.sha !== 'string' || typeof e.strikes !== 'number' || typeof e.setAside !== 'boolean') continue
      out[file] = { sha: e.sha, strikes: e.strikes, setAside: e.setAside, skipped: typeof e.skipped === 'number' ? e.skipped : 0, ...(typeof e.fingerprint === 'string' ? { fingerprint: e.fingerprint } : {}) }
    }
  } catch {
    // Missing or torn: nothing is set aside, which only means a bad file gets its retries again.
  }
  return out
}

/** Save the set-aside table; an empty table removes the file. Best effort: a failed save only forgets a strike. */
export function writeSetAside(dir: string, table: Record<string, SetAsideEntry>): void {
  try {
    if (Object.keys(table).length === 0) fs.rmSync(setAsidePath(dir), { force: true })
    else atomicWriteText(setAsidePath(dir), JSON.stringify(table))
  } catch {
    // Best effort, as above.
  }
}

/** Record the file about to be indexed, so a successor can tell what killed this daemon. One small unsynced write; the batch's `finally` clears it, so an orderly stop or a memory handoff, which both end between files, leaves nothing behind. */
export function markInFlight(dir: string, file: string, sha: string): void {
  const body = JSON.stringify({ pid: process.pid, path: file, sha })
  try {
    fs.writeFileSync(inFlightPath(dir), body)
  } catch {
    try {
      ensureDirSync(path.join(dir, 'queue'))
      fs.writeFileSync(inFlightPath(dir), body)
    } catch {
      // Best effort: with no record a deadly file is simply not set aside.
    }
  }
}

/** Remove the in-flight record. */
export function clearInFlight(dir: string): void {
  try {
    fs.rmSync(inFlightPath(dir), { force: true })
  } catch {
    // Best effort, as above.
  }
}

/** A stop that confirmed the end of a daemon removes the in-flight record that names that pid, so the next daemon counts no strike for a death it was asked to die; a record naming any other pid is left alone. */
export function clearInFlightOf(dir: string, pids: readonly number[]): void {
  if (pids.length === 0) return
  try {
    const parsed = JSON.parse(readBoundedWorkerStateText(inFlightPath(dir))) as Record<string, unknown>
    if (typeof parsed['pid'] === 'number' && pids.includes(parsed['pid'])) clearInFlight(dir)
  } catch {
    // No record, or an unreadable one that recoverInFlight clears itself.
  }
}

/** At daemon start: a record left by a daemon that is no longer alive means it died inside that file. Count a strike for that path and content; the second strike sets the file aside and names it in the worker log. A record whose pid is alive belongs to a running daemon and is left alone. */
export function recoverInFlight(dir: string): void {
  let record: { pid: number; path: string; sha: string }
  try {
    const parsed = JSON.parse(readBoundedWorkerStateText(inFlightPath(dir))) as Record<string, unknown>
    if (typeof parsed['pid'] !== 'number' || typeof parsed['path'] !== 'string' || typeof parsed['sha'] !== 'string') {
      clearInFlight(dir)
      return
    }
    record = { pid: parsed['pid'], path: parsed['path'], sha: parsed['sha'] }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') clearInFlight(dir)
    return
  }
  if (record.pid === process.pid || pidAlive(record.pid)) return
  const table = readSetAside(dir)
  const prev = table[record.path]
  const strikes = prev !== undefined && prev.sha === record.sha ? prev.strikes + 1 : 1
  const setAside = strikes >= SET_ASIDE_AFTER_STRIKES
  table[record.path] = { sha: record.sha, strikes, setAside, skipped: setAside && prev?.setAside === true ? prev.skipped : 0, fingerprint: PARSER_FINGERPRINT }
  writeSetAside(dir, table)
  clearInFlight(dir)
  if (setAside) {
    appendWorkerErrorLog(dir, `set aside ${record.path}: ${strikes} daemons died while indexing it with this content; it is retried when its content changes`)
  }
}

/** Read the serialized handoff state for a retiring RSS-limited worker. */
export function readWorkerRssHandoffState(dir: string): unknown {
  return JSON.parse(readBoundedWorkerStateText(path.join(dir, 'worker-rss-handoff.json')))
}

/** Is a detached worker currently running for this project? True only when the pid file names a live process that has recently written a PID-bound heartbeat. This rejects a stale PID whose number was reused by an unrelated process. */
export function isWorkerRunning(dir: string = dataDir()): boolean {
  const lease = judgeWorkerLease(dir, readPidFile(dir), 'heartbeat-only')
  switch (lease) {
    case 'heartbeat':
      return true
    case 'none':
    case 'dead':
    case 'grace':
    case 'unproven':
      return false
    default:
      return assertNever(lease)
  }
}

/** Could a worker still run for `dir` by pid identity, not heartbeat? Unreadable identity counts. */
export function workerIdentityUnsettled(dir: string = dataDir()): boolean {
  const pid = readPidFile(dir)
  if (pid === null) return false
  const identity = judgeDaemonIdentity(pid, {}, readInstallIdOrNull(dir))
  return identity === 'ours' || identity === 'unknown'
}

/** Absolute path to the auto-heal rate-limit marker for `dir`. */
function workerHealthCheckMarkerPath(dir: string): string {
  return path.join(dir, 'worker-healthcheck.marker')
}

/** Forget the liveness throttle, so the next ensureWorkerAlive judges the pid file at once. */
export function clearWorkerHealthCheckMarker(dir: string): void {
  fs.rmSync(workerHealthCheckMarkerPath(dir), { force: true })
}

/** Minimum time between {@link ensureWorkerAlive} liveness checks, so a burst of edit-hook calls (e.g. a multi-file refactor) doesn't re-check the pid file and attempt a respawn on every single one -- one check per interval is enough to notice and heal a dead daemon promptly. */
const WORKER_HEALTHCHECK_MIN_INTERVAL_MS = 5 * 60 * 1000

/** How long after a worker start that failed the next hook call may try again; short, so a first failure is not a five-minute outage, and long enough that a start that keeps failing is not retried on every hook call. */
const WORKER_FAILED_START_RETRY_MS = 30 * 1000

let startupWakeRequested = false

/** Best-effort auto-heal: if the detached worker for `dir` isn't running, start a fresh one. Before this, {@link startDetachedWorker} was only ever invoked from the `worker start` CLI command -- nothing anywhere restarted a daemon that died (crash, a manual `taskkill`, machine sleep/wake races, anything). A dead worker stayed dead indefinitely: the dirty queue kept accumulating, `token-goat read`/`symbol`/`section`/`outline` kept serving stale index content with no automatic recovery, until a human happened to notice and ran `worker start` by hand. Called from {@link postEditHandler in hooks_edit.ts}, the hot path where real work is actually queued for the worker to drain, self-rate-limited via a marker-file mtime ({@link WORKER_HEALTHCHECK_MIN_INTERVAL_MS}) so it isn't re-triggered on every hook call. Fail-soft throughout: marker-file I/O errors, spawn failures, and a lost {@link claimWorkerPidFile} race against a worker that started in the same instant are all swallowed -- this function's job is to nudge a dead worker back to life, never to guarantee one is running or to throw out of a hook handler. */
export function ensureWorkerAlive(dir: string = dataDir()): void {
  // Test-isolation escape hatch: this is the one auto-heal path that fires as an incidental side effect of exercising unrelated code (any test that drives postEditHandler), not a deliberate "test worker spawning" call -- without this, every such test spawned a REAL detached daemon child process, relying only on that daemon's own data-dir-deleted self-check to eventually notice and exit rather than never spawning it in the first place. tests/setup/isolate-home.ts pins TOKEN_GOAT_NO_WORKER_SPAWN='1' for exactly this reason; a test that deliberately wants real spawning through this function (worker.test.ts's own ensureWorkerAlive suite) opts back out by setting the var itself, the same override pattern used for the harness/embeddings pins. Never gates startDetachedWorker itself -- the explicit `worker start` CLI command and dedicated daemon e2e tests call that directly and must still spawn for real.
  if (process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] === '1') return
  // A build that may not raise the default index leaves the default folder's worker to the installed release; an explicit `worker start` is unchanged.
  if (buildMustAvoidDefaultFolder(dir)) return
  try {
    if (readWorkerCooldown(dir) !== null) return
  } catch {
    // A damaged pause file holds the worker back only for the longest pause from its last write; nothing but a running worker removes it, so a longer wait would be for good.
    const nowMs = Date.now()
    const damaged = damagedWorkerCooldown(dir, nowMs)
    if (damaged !== null) {
      if (damaged.untilMs > nowMs) return
      // Removed so the next hook neither logs it again nor reads it, and the worker's own write replaces it.
      try {
        fs.rmSync(damaged.path, { force: true })
        appendWorkerErrorLog(dir, `${new Date(nowMs).toISOString()} worker-cooldown.json was damaged and older than the longest pause; removed so a worker can start\n`)
      } catch {
        // Not removed: the pause still counts as over, and nothing is logged for a removal that did not happen.
      }
    }
  }
  const markerPath = workerHealthCheckMarkerPath(dir)
  try {
    const stat = fs.statSync(markerPath)
    // A marker dated more than a second ahead of the clock (clock set back, restored backup) is expired, never fresh; a smaller lead is timestamp rounding.
    const markerAge = Date.now() - stat.mtimeMs
    if (markerAge >= -1000 && markerAge < WORKER_HEALTHCHECK_MIN_INTERVAL_MS) return
  } catch {
    // No marker yet: first check ever for this data dir, proceed.
  }
  try {
    ensureDirSync(dir)
    fs.writeFileSync(markerPath, '')
  } catch {
    // If we can't even write the marker, don't let that block the liveness check below -- worst case we just check more often than intended.
  }
  // Read the pid once and judge only that pid: re-reading it at stop time would pick up a replacement another hook just spawned, which has not written its heartbeat yet, and tear down its pid file, leaving two daemons draining one queue.
  const livePid = readPidFile(dir)
  if (livePid !== null && pidAlive(livePid) && hasFreshWorkerHeartbeat(dir, livePid)) {
    // A live daemon keeps running the bundle it was spawned from, so after an upgrade or a rebuilt dist/token-goat.mjs it runs the pre-upgrade code until stopped; stop it the way `worker stop` does and spawn a fresh one.
    if (workerBundleMatches(dir) && !workerLacksOfflineMode(dir)) return
    // The only branch of this hook that runs a process-list query and a taskkill (both inside stopWorker, each bounded by resident_process.ts::processQueryTimeoutMs): it needs a live daemon on a bundle that no longer matches, or one started without the offline mode this process has on, so it runs once per upgrade or per offline switch. It does not return: the spawn below follows it, as it follows a dead or missing daemon, unless the pid file now names a replacement.
    stopWorker(dir, livePid)
    // The pid file naming anyone else now means another hook already replaced the daemon; spawning too would start a second one.
    const nowPid = readPidFile(dir)
    // A daemon the stop could not confirm (no install id on its command line, a denied kill) is still alive under its pid file: it counts as alive, and no second worker is spawned beside it. After a confirmed kill the file is gone, so the spawn below proceeds.
    if (nowPid !== null && (nowPid !== livePid || pidAlive(livePid))) return
  }
  // Keep ordinary liveness, throttling and upgrade checks inside the bounded canonical child. Only the actual spawn must move outside its strict job.
  if (process.env['TG_SESSION_START_DEFER_WORKER'] === '1') {
    if (!startupWakeRequested) {
      startupWakeRequested = true
      process.stderr.write('\x1eTG_WORKER_WAKE_V1\x1e\n')
    }
    return
  }
  try {
    startDetachedWorker({ dataDir: dir })
  } catch (e) {
    if (e instanceof WorkerAlreadyRunningError) return
    // The marker was written before the spawn, so a failed start would otherwise leave the folder without a worker for the whole throttle; date it so only the short retry back-off is left, which also keeps a start that keeps failing from respawning on every hook call.
    try {
      const retryAt = new Date(Date.now() - (WORKER_HEALTHCHECK_MIN_INTERVAL_MS - WORKER_FAILED_START_RETRY_MS))
      fs.utimesSync(markerPath, retryAt, retryAt)
    } catch {
      // best-effort: the full throttle then applies, as before.
    }
    try {
      appendWorkerErrorLog(
        dir,
        `${new Date().toISOString()} ensureWorkerAlive: auto-restart failed: ${extractErrorMessage(e)}\n`,
      )
    } catch {
      // best-effort
    }
  }
}

/** Which kind of process a pid file's pid is right now (kill_verdict.ts::Identity): this install's worker daemon ('ours'), another live program ('reused'), no process ('exited'), or 'unknown' because the query failed or the system showed no command line for a process that exists. */
type DaemonIdentity = Identity

export interface StopWorkerOptions {
  /** Looks up one pid's command line, telling a gone process from a failed query; defaults to resident_process.ts::queryProcessCommandLine. */
  readonly queryCommandLine?: (pid: number) => CommandLineQuery
  /** The launcher a worker of this install runs on; defaults to {@link daemonEntryScript}. */
  readonly entryScript?: string
  /** Test seam for the install- and data-directory-scoped stray scan performed by {@link stopWorkerAndStraysDetailed}. */
  readonly retireStrays?: (installId: string, dataDir: string, skip: readonly number[]) => Promise<RetireReport>
}

export interface StopWorkerAndStraysResult extends StopWorkerResult {
  readonly residents: RetireReport
}

/** Stop the recorded worker, reap worker residents whose argv matches this data directory and install id, and report any process not confirmed gone. */
export async function stopWorkerAndStraysDetailed(dir: string = dataDir(), expectedPid?: number, opts: StopWorkerOptions = {}): Promise<StopWorkerAndStraysResult> {
  const primary = stopWorkerDetailed(dir, expectedPid, opts)
  const installId = readInstallIdOrNull(dir)
  if (installId === null) {
    if (primary.leftRunning === null && readPidFile(dir) === null) {
      return {
        stopped: primary.stopped,
        leftRunning: null,
        residents: { retired: [], survivors: [] },
      }
    }
    return {
      stopped: false,
      leftRunning: primary.leftRunning,
      residents: { retired: [], survivors: [], unreadable: 'this data directory has no readable install id' },
    }
  }
  const residents = opts.retireStrays !== undefined
    ? await opts.retireStrays(installId, dir, primary.leftRunning === null ? [] : [primary.leftRunning])
    : await (await import('./stray_residents.js')).retireStrayResidents({
      kinds: ['worker'],
      installId,
      dataDir: dir,
      skip: primary.leftRunning === null ? [] : [primary.leftRunning],
    })
  const unresolved = [
    ...residents.survivors,
    ...(residents.notTried ?? []),
    ...(residents.unconfirmed ?? []),
  ]
  clearInFlightOf(dir, residents.retired)
  const confirmedGone = primary.stopped || residents.retired.length > 0
  const clean = residents.unreadable === undefined && unresolved.length === 0
  return {
    stopped: confirmedGone && clean,
    leftRunning: primary.leftRunning ?? unresolved[0] ?? null,
    residents,
  }
}

/** A pid claim is not proof; failed queries and hidden command lines remain unknown. */
function judgeDaemonIdentity(pid: number, opts: StopWorkerOptions, installId: string | null): DaemonIdentity {
  const answer = (opts.queryCommandLine ?? queryProcessCommandLine)(pid)
  if (answer.status !== 'found') return answer.status === 'gone' ? 'exited' : 'unknown'
  if (answer.commandLine.trim() === '') return 'unknown'
  const line = answer.commandLine
  if (installId !== null && isResidentCommand(line, ['worker']) && ownsInstallId(line, installId)) return 'ours'
  if (!isResidentOfInstall(line, opts.entryScript ?? daemonEntryScript(), ['worker'])) return 'reused'
  if (installId !== null && ownsInstallId(line, installId)) return 'ours'
  return hasInstallIdToken(line) ? 'reused' : 'unknown'
}

/** The install id this data directory's workers carry, or null when absent or unreadable. */
function readInstallIdOrNull(dir: string): string | null {
  const read = readInstallId(dir)
  return read.status === 'ok' ? read.id : null
}

/** End pid (or its tree): 'refused' for this or its parent, 'denied' on EPERM, else 'ended', ESRCH too. */
function endDaemon(pid: number, scope: 'tree' | 'single', recheck: () => DaemonIdentity): 'ended' | 'refused' | 'denied' {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return 'refused'
  const treeKill: { taskkillOk?: boolean } = {}
  if (scope === 'tree' && process.platform === 'win32' && terminateProcessTree(pid, true, treeKill)) return 'ended'
  // A pid still answering after taskkill exited 0 may have been reused, so it is judged but never killed.
  if (scope === 'tree' && process.platform === 'win32' && treeKill.taskkillOk === true) {
    const identity = recheck()
    return identity === 'reused' || identity === 'exited' ? 'ended' : 'denied'
  }
  // The pid may have been reused after a failed tree kill, so re-judge it before the bare kill.
  if (scope === 'tree' && process.platform === 'win32') {
    const identity = recheck()
    if (identity === 'reused' || identity === 'exited') return 'ended'
    if (identity === 'unknown') return 'denied'
  }
  try {
    process.kill(pid)
  } catch (err) {
    // ESRCH: the process exited between the check and the kill, which is the outcome asked for. EPERM: still running (an elevated worker, or a reused number owned by another user), so it was not ended and the caller must neither report it as stopped nor unname it.
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? 'denied' : 'ended'
  }
  return 'ended'
}

/** What {@link stopWorkerDetailed} did: whether a live worker was ended, and the pid it could not end (the kill was denied, EPERM) when there was one. */
export interface StopWorkerResult {
  readonly stopped: boolean
  /** The pid of a live process the stop was not permitted to end, whose pid file was therefore kept; null otherwise. */
  readonly leftRunning: number | null
}

/** The line `worker stop` prints when the kill was denied: the process is still running and still named by its pid file. */
export function workerLeftRunningNote(pid: number): string {
  return `Worker (pid ${pid}) left running: it was not stopped, because the operating system denied the stop (EPERM: owned by another user or elevated) or the system would not show whose process it is, so it was not signalled. Its pid file was kept so a new worker is not started beside it; stop it from an account with the same rights.`
}

/** Kill the detached worker for this project, if one is running. Returns true when a live worker was found and signalled; false when no pid file existed, the recorded pid was already dead, it is alive but proves no worker lease (no fresh heartbeat naming it, and a pid file older than the startup grace), the lease holder is not this install's worker (a reused pid: left alone, and its pid file dropped as stale), or the kill was denied (EPERM: still running, see {@link stopWorkerDetailed}). The pid file is removed in the killed, dead and stale cases so the slate is clean afterwards, and left in place in the lease-less and the EPERM cases: a live worker the stop could not end must stay named, or the next start spawns a second one beside it. */
export function stopWorker(dir: string = dataDir(), expectedPid?: number, opts: StopWorkerOptions = {}): boolean {
  return stopWorkerDetailed(dir, expectedPid, opts).stopped
}

/** What stopWorkerDetailed did with a pid; 'unidentified' is a pid the system would not show, left alone. */
type StopOutcome = 'unproven' | 'dead' | 'not-a-worker' | 'refused' | 'ended' | 'denied' | 'unidentified'

/** The worker a lease proves, ended according to who the pid really is. */
function endLeaseHolder(pid: number, opts: StopWorkerOptions, installId: string | null): StopOutcome {
  // Even a lease can name a reused pid (the daemon crashed inside the heartbeat window, or the pid file is a fresh claim over a dead one), so the command line decides, and only a confirmed worker loses its tree.
  const identity = judgeDaemonIdentity(pid, opts, installId)
  const recheck = (): DaemonIdentity => judgeDaemonIdentity(pid, opts, installId)
  // 'unknown' (failed query, or no command line shown) proves nothing about the pid: kept and never signalled.
  switch (identity) {
    case 'ours':
      return endDaemon(pid, 'tree', recheck)
    case 'unknown':
      return 'unidentified'
    case 'reused':
    case 'exited':
      return 'not-a-worker'
    default:
      return assertNever(identity)
  }
}

/** {@link stopWorker} with the EPERM outcome reported, so a caller can say the worker was left running instead of that none was found. */
export function stopWorkerDetailed(dir: string = dataDir(), expectedPid?: number, opts: StopWorkerOptions = {}): StopWorkerResult {
  const pid = readPidFile(dir)
  if (pid === null) return { stopped: false, leftRunning: null }
  // If the caller judged a specific pid mismatched/stale earlier and the pid file now names someone else, another hook already raced ahead of us (stopped it and spawned a replacement); do nothing rather than tearing down that replacement's pid file before it can prove itself alive.
  if (expectedPid !== undefined && pid !== expectedPid) return { stopped: false, leftRunning: null }
  // A daemon still inside its startup grace has written no heartbeat yet, so it is alive but not "running" by heartbeat alone; stop used to skip the kill and then remove its pid file anyway, which stranded it: running, invisible, and with nothing left naming it. The same two proofs reclaimStalePidFile trusts decide who is ours. A live pid with neither proof (a stale heartbeat, a reused pid) is left alone and so is its pid file: it retires itself once reclaimed, and removing the file here would only strand it.
  const lease = judgeWorkerLease(dir, pid, 'with-grace')
  // A live pid that proves no lease (no fresh heartbeat naming it, pid file older than the grace) may be an unrelated process that reused the number: neither signalled nor unnamed.
  let outcome: StopOutcome
  switch (lease) {
    case 'unproven':
      outcome = 'unproven'
      break
    case 'none':
    case 'dead':
      outcome = 'dead'
      break
    case 'heartbeat':
    case 'grace':
      outcome = endLeaseHolder(pid, opts, readInstallIdOrNull(dir))
      break
    default:
      return assertNever(lease)
  }
  // A denied kill leaves a live worker: its pid file stays, since removing it would let the next start spawn a second worker beside it.
  switch (outcome) {
    case 'denied':
    case 'unidentified':
      return { stopped: false, leftRunning: pid }
    case 'unproven':
      return { stopped: false, leftRunning: null }
    case 'dead':
    case 'not-a-worker':
    case 'refused':
    case 'ended':
      break
    default:
      return assertNever(outcome)
  }
  // Only remove the pid file when it still names the pid we just killed -- never unconditionally. A concurrent `worker start` can observe the killed pid as dead and reclaim the slot (via claimWorkerPidFile) with a brand-new daemon's pid between our kill above and this cleanup; an unconditional rmSync here would delete that new daemon's pid file out from under it, orphaning it (no pid file left for a later stopWorker to find), which a subsequent `worker start` would then "fix" by spawning a third daemon -- two live daemons draining the same queue. Same guard style as the exit handler in worker.ts::runDetachedWorkerDaemon.
  if (readPidFile(dir) === pid) {
    try {
      fs.rmSync(workerPidPath(dir), { force: true })
    } catch {
      // best-effort cleanup
    }
  }
  if (outcome === 'ended') clearInFlightOf(dir, [pid])
  return { stopped: outcome === 'ended', leftRunning: null }
}

/** Thrown by {@link startDetachedWorker} when it loses the {@link claimWorkerPidFile} startup race to a daemon that already holds the pid-file slot (a genuine already-running worker, or a concurrent `worker start` invocation that won the race first). */
export class WorkerAlreadyRunningError extends Error {
  constructor(message = 'worker already running') {
    super(message)
    this.name = 'WorkerAlreadyRunningError'
  }
}

/** Thrown by {@link startDetachedWorker}, before anything is spawned, when the data directory refuses a write: the worker keeps its pid file, queue and index there, so a daemon started against it could only fail, with no pid file for `worker stop` to find it by. */
export class WorkerDataDirUnwritableError extends Error {
  constructor(dir: string, cause: unknown) {
    super(`the data directory ${displaySafeText(dir)} cannot be written (${extractErrorMessage(cause)}), and the worker keeps its pid file, queue and index there; make it writable and run \`token-goat worker start\` again`, { cause })
    this.name = 'WorkerDataDirUnwritableError'
  }
}

/** The error writing a file into `dir` raises, or undefined when the write succeeds. A real write rather than an access() check, because on Windows access() consults only the read-only attribute and passes a directory whose ACL denies the write. */
export function dataDirWriteRefusal(dir: string): unknown {
  const probe = path.join(dir, `.write-probe-${process.pid}`)
  try {
    fs.writeFileSync(probe, '')
  } catch (e) {
    return e
  }
  try {
    fs.rmSync(probe, { force: true })
  } catch {
    // Best-effort: the write succeeded, which is all this asks.
  }
  return undefined
}

// Safe with no identity re-check only because both callers run synchronously right after the spawn.
/** Kill a daemon {@link startDetachedWorker} spawned but cannot keep, and drop the parent's reference to it so the calling process can exit. */
function discardSpawnedWorker(child: ChildProcess, pid: number): void {
  // This process just started the child, so the pid is its own by handle: it is ended whatever its command line shows, and nothing it could hold needs a tree kill yet.
  endDaemon(pid, 'single', () => 'ours')
  // owner: none, the daemon was killed just above; dies when that kill lands, and the unref only lets the caller exit.
  child.unref()
}

/** The outcome of an exclusive create of the pid file: this writer made it ('created'), or one already stood ('exists'). */
type PidFileCreate = 'created' | 'exists'

/** Writes the pid text into a file the claim created; tests inject one that fails. */
export type PidFileWriter = (pidPath: string, text: string) => void

function createPidFileExclusive(
  dir: string,
  pid: number,
  writePid: PidFileWriter = (pidPath, text) => fs.writeFileSync(pidPath, text, { flag: 'wx' }),
): PidFileCreate {
  try {
    writePid(workerPidPath(dir), `${pid}\n`)
    return 'created'
  } catch (writeError) {
    if ((writeError as NodeJS.ErrnoException).code === 'EEXIST') return 'exists'
    throw writeError
  }
}

/** Atomically claim the worker pid file, preventing concurrent starts from overwriting each other. A matching PID is idempotent because the daemon may claim before its parent does post-spawn. A live different owner is refused; dead, stale or unreadable owners are reclaimed under a lock. A claimer that finds the reclaim lock held loses. The boolean tells {@link startDetachedWorker} whether to discard the child it spawned. */
export function claimWorkerPidFile(dir: string, pid: number): boolean {
  const pidPath = workerPidPath(dir)
  const created = createPidFileExclusive(dir, pid)
  switch (created) {
    case 'created':
      // No pid file existed, so a note left by an earlier claim names a daemon this claim did not displace.
      removeDisplacedNote(dir)
      return true
    case 'exists':
      break
    default:
      return assertNever(created)
  }

  // The judgement and the remove-and-recreate run under one lock: two claimers that both judged the same pid stale would otherwise each remove the file, and the second remove would land on the pid file the first had just written, so both would win and the loser's daemon, never having seen its own pid on disk, would never retire. A claimer that finds the lock held loses, since whoever holds it is reclaiming the same slot.
  const reclaimed = withFileLock(
    `${pidPath}.reclaim`,
    () => (readPidFile(dir) === pid ? true : reclaimStalePidFile(dir, pid)),
    { waitMs: 0 },
  )
  return reclaimed ?? readPidFile(dir) === pid
}

/** Re-claim the pid file this daemon removed on a ceiling retire; false when another claimant holds it. */
export function reclaimWorkerPidFile(dir: string, pid: number, writePid?: PidFileWriter): boolean {
  if (createPidFileExclusive(dir, pid, writePid) === 'created') {
    removeDisplacedNote(dir)
    return true
  }
  // Not created: another claimant holds the file, or our own removal failed and it still names this pid.
  return readPidFile(dir) === pid
}

/** An outer startup owner launches the daemon itself, without a bootstrap. */
export function claimCurrentWorker(dir: string): boolean {
  ensureDirSync(dir)
  if (!claimWorkerPidFile(dir, process.pid)) return false
  try {
    fs.writeFileSync(workerStampPath(dir), currentDaemonStamp())
  } catch {
    // A missing stamp is already handled by the ordinary liveness check.
  }
  return true
}

/** Absolute path to the note a claim leaves for the daemon it installs: one line per pid whose slot it took over, `<pid> <epoch ms> <data dir>`. */
export function displacedWorkerPath(dir: string): string {
  return `${workerPidPath(dir)}.displaced`
}

/** The pids in the note that a claim for `dir` wrote less than `maxAgeMs` before `nowMs`: a note outliving its claim, written for another data dir, or in the old pid-only format names nothing, since its pid may long since belong to an unrelated process. */
export function readDisplacedPids(dir: string, nowMs: number = Date.now(), maxAgeMs: number = WORKER_STARTUP_GRACE_MS): number[] {
  // The default age is one startup grace, which fails safe: an older note is dropped, so a stray stays until the next upgrade and no pid is signalled on a stale name.
  let text: string
  try {
    text = fs.readFileSync(displacedWorkerPath(dir), 'utf8')
  } catch {
    return []
  }
  const pids: number[] = []
  for (const line of text.split('\n')) {
    const m = /^(\d+) (\d+) (.+?)\r?$/.exec(line)
    if (m === null) continue
    const pid = Number(m[1])
    const age = nowMs - Number(m[2])
    if (pid > 0 && age >= 0 && age < maxAgeMs && sameDataDir(m[3]!, dir) && !pids.includes(pid)) pids.push(pid)
  }
  return pids
}

function removeDisplacedNote(dir: string): void {
  try {
    fs.rmSync(displacedWorkerPath(dir), { force: true })
  } catch {
    // best-effort: a note that stays is ignored once it is older than the startup grace
  }
}

export interface DisplacedRetireOptions {
  /** Reads one pid's command line; null reads as gone. Defaults to the real query. */
  readonly readCommandLine?: (pid: number) => string | null
  /** The same read as a three-way answer, which tells a pid that is gone from a query that failed (the failed one is logged and not ended); takes precedence over `readCommandLine`. */
  readonly queryCommandLine?: (pid: number) => CommandLineQuery
  /** Total time the holder loop may take; defaults to the one-query bound, resident_process.ts::PROCESS_QUERY_TIMEOUT_MS. */
  readonly deadlineMs?: number
}

/** A holder whose command line the system hides (an elevated process asked from this account), or whose query failed, is an unknown, not a stranger: it is not signalled, and this function returns nothing to carry that, so the daemon's own error log names the pid that may still run beside it (the convention of worker.ts and reconcile_requests.ts for a daemon's notes). */
function noteUnconfirmedHolder(dir: string, holder: number, why: 'hidden' | 'failed'): void {
  const reason = why === 'hidden' ? 'its command line is hidden by the system (an elevated process)' : 'its command line could not be read'
  appendWorkerErrorLog(dir, `${new Date().toISOString()} displaced worker pid ${holder}: ${reason}, so it was not ended and may still be a worker of this install; end it yourself if it is one\n`)
}

/** Ends the displaced worker only when a fresh command line proves it belongs to this install. */
export function retireDisplacedWorker(dir: string, opts: DisplacedRetireOptions = {}): void {
  const holders = readDisplacedPids(dir)
  try {
    fs.rmSync(displacedWorkerPath(dir), { force: true })
  } catch {
    return
  }
  const entry = daemonEntryScript()
  const installRead = readInstallId(dir)
  const installId = installRead.status === 'ok' ? installRead.id : null
  const isThisInstallWorker = (cmd: string): boolean =>
    isResidentOfInstall(cmd, entry, ['worker']) ||
    (installId !== null && isResidentCommand(cmd, ['worker']) && ownsInstallId(cmd, installId))
  const query = opts.queryCommandLine ?? (opts.readCommandLine !== undefined ? lineReaderAsQuery(opts.readCommandLine) : queryProcessCommandLine)
  // The holder's command line, or null when there is nothing to judge: gone, or no evidence (hidden or a failed query), which is logged and is never taken for a stranger.
  const lineOf = (holder: number): string | null => {
    const answer = query(holder)
    if (answer.status === 'gone') return null
    if (answer.status === 'failed' || answer.commandLine.trim() === '') {
      noteUnconfirmedHolder(dir, holder, answer.status === 'failed' ? 'failed' : 'hidden')
      return null
    }
    return answer.commandLine
  }
  // Each holder costs up to two synchronous queries on this daemon's event loop, and a note can name several: past one query bound in total the rest are left for the next upgrade.
  const deadline = Date.now() + (opts.deadlineMs ?? PROCESS_QUERY_TIMEOUT_MS)
  for (const holder of holders) {
    if (Date.now() >= deadline) break
    if (holder === process.pid || !pidAlive(holder) || hasFreshWorkerHeartbeat(dir, holder)) continue
    const cmd = lineOf(holder)
    if (cmd === null || !isThisInstallWorker(cmd)) continue
    // The query above can take seconds on a cold machine, and the OS may have reused the pid since: signal only what a second read, taken right before, still shows as this install's daemon.
    const latest = lineOf(holder)
    if (latest !== null && isThisInstallWorker(latest) && terminateProcessTree(holder, false)) clearInFlightOf(dir, [holder])
  }
}

/** Replaces the pid file with `pid` when the pid it names holds no worker lease; returns false when that pid is a live worker or another claimer wins the recreate. Runs only under claimWorkerPidFile's reclaim lock. */
function reclaimStalePidFile(dir: string, pid: number): boolean {
  const pidPath = workerPidPath(dir)
  const existingPid = readPidFile(dir)
  const lease = judgeWorkerLease(dir, existingPid, 'with-grace')
  switch (lease) {
    case 'heartbeat':
    case 'grace':
      return false
    case 'none':
    case 'dead':
    case 'unproven':
      break
    default:
      return assertNever(lease)
  }
  // Stale, dead, or unreadable: reclaim the slot. Never signal the pid it names from here: this path is reached only when that pid proves no worker lease, which is what a daemon killed without its exit handler leaves behind once the OS reuses its pid, and this claim spawns no process-list query on the hook path it can run on (ensureWorkerAlive reaches it through startDetachedWorker); the one query on that path is stopWorker's, in the upgrade branch above. A 2.9.30 daemon whose slot was reclaimed this way never exited on its own and piled up, one per reclaim, so the claim leaves a note for the daemon it installs, which ends the old one once it owns the slot (see retireDisplacedWorker).
  try {
    // A note no daemon has consumed yet is carried over, so a second claim does not strand the pid the first one named; only pids still alive and written within the startup grace are kept.
    const held = readDisplacedPids(dir).filter((p) => p !== pid && pidAlive(p))
    if (existingPid !== null && existingPid !== pid && pidAlive(existingPid) && !held.includes(existingPid)) held.push(existingPid)
    const stamp = Date.now()
    if (held.length === 0) fs.rmSync(displacedWorkerPath(dir), { force: true })
    else fs.writeFileSync(displacedWorkerPath(dir), held.map((p) => `${p} ${stamp} ${dir}\n`).join(''))
  } catch {
    // best-effort: without the note a stale daemon is simply not retired here
  }
  try {
    fs.rmSync(pidPath, { force: true })
  } catch {
    // best-effort
  }
  let recreated: PidFileCreate
  try {
    recreated = createPidFileExclusive(dir, pid)
  } catch (e2) {
    removeDisplacedNote(dir)
    throw e2
  }
  switch (recreated) {
    case 'created':
      return true
    case 'exists':
      // A first-time claimer's create, which takes no lock, landed between the remove and this create: report already-running rather than clobber it.
      removeDisplacedNote(dir)
      return false
    default:
      return assertNever(recreated)
  }
}

/** The script the daemon child must be spawned on: the CLI launcher sitting next to this module, when there is one. `fileURLToPath(import.meta.url)` is not it, and only looked like it while the core build emitted a single file. Under `splitting: true` this module's code lands in a hashed chunk, which has no entrypoint of its own: spawning it starts a process that loads a library and exits without ever reaching the `--worker-daemon` dispatch, so `worker start` reported a pid for a child that was already dead and no drain heartbeat ever appeared. Every chunk is emitted beside the launcher, so resolving it by name is stable however the bundler arranges the code, and it re-enables the V8 compile cache for the child as a side benefit. Falls back to this module's own path for a non-bundled (source) run, where no launcher exists beside it. */
export function daemonEntryScript(): string {
  const self = fileURLToPath(import.meta.url)
  const launcher = path.join(path.dirname(self), 'token-goat.mjs')
  try {
    if (fs.existsSync(launcher)) return launcher
  } catch {
    // An unreadable dist dir is no reason to fail the spawn -- fall through to the module path.
  }
  return self
}

/** Identity of the bundle a freshly spawned daemon would run right now: the entry script path plus its size and mtime, cheap enough (one stat) to call from the hot `ensureWorkerAlive` path on every hook invocation. Falls back to the bare path if the file is momentarily unreadable, which just makes the next comparison a mismatch rather than throwing. Exported so a test can stamp a fixture pid file with the exact value the real code would compare against. */
export function currentDaemonStamp(): string {
  const entry = daemonEntryScript()
  try {
    const st = fs.statSync(entry)
    return `${entry}|${st.size}|${Math.trunc(st.mtimeMs)}`
  } catch {
    return entry
  }
}

/** False only when another install's entry script is definitely gone (ENOENT); any other read failure counts as present, so a busy disk never replaces a healthy worker. */
function otherEntryMayStillRun(entry: string): boolean {
  try {
    fs.statSync(entry)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** True when the daemon behind `dir` needs no restart: either its stamp names the exact bundle {@link currentDaemonStamp} resolves to right now, or its stamp names a different install's entry script that still exists -- two installs (e.g. a global npm install and a worktree/temp-copy dist/) sharing one data dir must never restart each other's daemon just because their entry paths differ. False (restart) only for a missing/unparseable stamp (pre-upgrade pid-file format) or a stamp naming this same entry script with a different size/mtime (this install was rebuilt or upgraded). */
function workerBundleMatches(dir: string): boolean {
  let raw: string
  try {
    raw = fs.readFileSync(workerStampPath(dir), 'utf8').trim()
  } catch {
    return false
  }
  const parts = raw.split('|')
  if (parts.length !== 3) return false
  const [entry, sizeStr, mtimeStr] = parts
  if (entry !== daemonEntryScript()) return otherEntryMayStillRun(entry ?? '')
  const size = Number(sizeStr)
  const mtimeMs = Number(mtimeStr)
  if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return false
  try {
    const st = fs.statSync(entry)
    return st.size === size && Math.trunc(st.mtimeMs) === mtimeMs
  } catch {
    return false
  }
}

/** Spawn the drain loop as a detached child process and record its pid. The child runs `node <CLI entry> --worker-daemon` (see {@link daemonEntryScript}) with the poll interval and data dir passed via env (a detached process cannot share `workerData`). The child is `unref`'d so the launching CLI can exit immediately. Returns the child pid (or throws if the spawn itself fails synchronously). The pid file is claimed via {@link claimWorkerPidFile} AFTER the child is spawned (a detached child's real pid can't be known beforehand) but BEFORE it is `unref`'d or returned to the caller: if the claim loses the race to an already-running daemon, the just-spawned duplicate child is killed immediately and {@link WorkerAlreadyRunningError} is thrown, so no orphaned second daemon is ever left running. */
export function startDetachedWorker(opts?: WorkerOptions): number {
  const pollIntervalMs = resolvePollIntervalMs(opts?.pollIntervalMs)
  // The default singleton dir is global.db; explicit dataDir overrides keep their own pid file.
  const dir = path.resolve(opts?.dataDir ?? dataDir())
  try {
    ensureDirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.existsSync(dir)) throw e
  }
  // Asked before spawning, because nothing after the spawn can undo it cleanly: the pid-file claim below was the first write, so an unwritable directory threw there with a daemon already running and still referenced, which hung `worker start` and left the daemon with no pid file for `worker stop` to find.
  const refusal = dataDirWriteRefusal(dir)
  if (refusal !== undefined) throw new WorkerDataDirUnwritableError(dir, refusal)

  // Never the caller's directory. The caller is usually a hook running inside the user's project, and on Windows a working directory is an open handle, so a daemon that inherited one kept a throwaway working copy undeletable for as long as it lived. The temp directory, where the hook server sits for the same reason, and not the data directory: `uninstall --purge` and a test's teardown delete that one right after `worker stop`, and a daemon still exiting from inside it made the delete fail. The data directory, created just above, only when TEMP names a directory that is gone, since a spawn into a missing directory starts nothing. (Kept out of the options object below: esbuild ships a comment written there in the hook bundle.)
  const cwd = fs.existsSync(os.tmpdir()) ? os.tmpdir() : dir
  // installIdArgs creates the install id when the data directory has none, so every daemon started here carries it and `worker stop` can confirm it.
  const child: ChildProcess = spawn(
    process.execPath,
    [daemonEntryScript(), '--worker-daemon', ...installIdArgs(dir), '--data-dir', dir],
    {
      cwd,
      // owner: none, the daemon outlives its launcher on purpose; dies when its pid file or data directory is gone, when it sits idle, or on `worker stop` (runWorkerLoop, runDetachedWorkerDaemon).
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: withResidentHeapCap({
        ...withoutHookDeadline(withoutOwnerToken(withEnvProxyEnabled(process.env))),
        TG_WORKER_POLL_MS: String(pollIntervalMs),
        TG_WORKER_DATA_DIR: dir,
        TOKEN_GOAT_DATA_DIR: dir,
      }),
    },
  )
  // A spawn that cannot start returns a child with no pid and emits the cause as an 'error' event after this function returns, outside every caller's try/catch. Unheard, that event is an uncaught exception that crashes the hook whose ensureWorkerAlive asked. The throw below already reports the failure, which ensureWorkerAlive logs, and no pid file is claimed, so its next check retries.
  child.on('error', () => undefined)

  const pid = child.pid
  if (pid === undefined) {
    throw new Error('startDetachedWorker: spawn produced no pid')
  }
  // Before the pid-file claim and before anything can fail: the daemon is already booting at the launcher's priority, and a launcher is usually a hook running at normal.
  applyIndexingPriorityTo(pid)

  let claimed: boolean
  try {
    claimed = claimWorkerPidFile(dir, pid)
  } catch (e) {
    discardSpawnedWorker(child, pid)
    throw e
  }
  if (!claimed) {
    discardSpawnedWorker(child, pid)
    throw new WorkerAlreadyRunningError()
  }

  // Best-effort: a failed write here just leaves the stamp missing, which workerBundleMatches already treats as a mismatch on the next check -- no worse than before this daemon ever stamped anything.
  try {
    fs.writeFileSync(workerStampPath(dir), currentDaemonStamp())
  } catch {
    // best-effort
  }
  // The settings the child inherited, recorded for the same reason; a failed write leaves the record missing, which reads as unknown and restarts nothing.
  try {
    const record: WorkerEnvRecord = { offline: envBool('TOKEN_GOAT_OFFLINE', false), vars: configEnvDigest() }
    fs.writeFileSync(workerEnvStampPath(dir), JSON.stringify(record))
  } catch {
    // best-effort
  }

  // owner: none, the daemon outlives its launcher on purpose; dies when its pid file or data directory is gone, when it sits idle, or on `worker stop`.
  child.unref()
  return pid
}
