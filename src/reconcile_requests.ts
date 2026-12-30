/** The worker's side of a reconcile request: a hook that knew files changed but could not learn which (a branch switch whose changed-file list git failed to produce in time) leaves the project in `queue/reconcile.txt`, and the drain sweeps it here, off the hook's time budget. Kept apart from worker.ts, whose loop awaits {@link drainReconcileRequestsAsync}. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { appendReconcileRequest, parseReconcileRequests, reconcileRequestPathFor } from './dirty_queue.js'
import { getDb, getReadDb } from './db.js'
import { indexedRootsUnder, isIndexedRoot, nearestIndexedRoot } from './indexed_roots.js'
import { commonGitDir } from './nested_worktrees.js'
import { reconcileProjectWith } from './reconcile.js'
import { readGitMark } from './reconcile_stamp.js'
import { listTrackedFilesAsync, type TrackedFilesResult } from './repomap.js'
import { projectScopeClause } from './sql_path.js'
import { atomicWriteText, foldPath, runGitAsyncLazy } from './util.js'
import { appendWorkerErrorLog, writeDrainHeartbeat } from './worker_lifecycle.js'

/** Whether `root` is a submodule or nested clone of an indexed project that the index already holds a file of. A repository of its own is not an indexed root, but the worker indexes its edited files under the outer project, so a request for it is swept when that happened; one the index holds no file of was never indexed, and a linked worktree of the outer repository (same common git directory) has its own copy of every file, which the outer index must not take. */
function isIndexedSubmodule(root: string, dbPath: string): boolean {
  try {
    const outer = nearestIndexedRoot(root, dbPath)
    if (outer === undefined) return false
    const own = commonGitDir(root)
    const outerCommon = commonGitDir(outer)
    // A submodule's git directory has no commondir, so it reads null here; only a checkout sharing the outer repository's directory is refused.
    if (own !== null && outerCommon !== null && foldPath(path.resolve(own)) === foldPath(path.resolve(outerCommon))) return false
    const scope = projectScopeClause('path')
    return getDb(dbPath).prepare(`SELECT 1 FROM files WHERE ${scope.clause} LIMIT 1`).get(...scope.params(root)) !== undefined
  } catch {
    return false
  }
}

/** What became of one requested project, for the worker's error log. */
function logOutcome(dir: string, projectDir: string, outcome: string): void {
  appendWorkerErrorLog(dir, `${new Date().toISOString()} reconcile request for ${projectDir}: ${outcome}\n`)
}

/** Claim the reconcile-request file for `dir` by rename, as the drain claims the dirty queue, and return the claimed path; null when there is nothing to do. A claim left behind by a drain that died mid-sweep is returned first, so its requests are not lost. */
function claimReconcileRequests(dir: string): string | null {
  const live = reconcileRequestPathFor(dir)
  const claimed = `${live}.draining`
  if (fs.existsSync(claimed)) return claimed
  if (!fs.existsSync(live)) return null
  try {
    fs.renameSync(live, claimed)
    return claimed
  } catch {
    // A writer holding the file open (Windows) keeps the claim from succeeding; the next cycle tries again.
    return null
  }
}

// Minimum gap between two sweeps of one repository. Hooks raise a request per shell call that may change files (shell_writes.ts), and a sweep stats every tracked file, so a burst of requests for one repository is coalesced into one sweep per window and the rest wait for it. A policy constant, not a measured optimum: well above the 2 s worker cycle, well below the delay a reconcile exists to bound.
export const SWEEP_MIN_INTERVAL_MS = 30_000

interface DeferredRequest {
  dir: string
  projectDir: string
  dueMs: number
}

const lastSweptMs = new Map<string, number>()
const rootOfRequest = new Map<string, string>()
const deferredRequests = new Map<string, DeferredRequest>()
// Drain calls so far in this process; the git-timeout backoff counts its wait in these.
let drainCycle = 0
// limit: git-timeout retry wait doubles 1, 2, 4 to 8 cycles; revisit-when: timeouts repeat at the cap
const GIT_TIMEOUT_BACKOFF_CAP_CYCLES = 8
// limit: dropped after 6 git failures to answer in a row; revisit-when: a dropped repo answers git
const GIT_TIMEOUT_DROP_AFTER = 6
const gitTimeoutRetry = new Map<string, { failures: number; retryAtCycle: number }>()
/** A short token that changes whenever a root is recorded or re-recorded in the index at `dbPath`: the row count and the latest record time. `no-db` when the file is missing, null when it cannot be read, and a caller treats null as never equal to anything. */
function indexedRootsStamp(dbPath: string): string | null {
  if (!fs.existsSync(dbPath)) return 'no-db'
  try {
    const row = getReadDb(dbPath).prepare('SELECT COUNT(*) AS n, COALESCE(MAX(indexed_ms), 0) AS latest FROM indexed_roots').get() as { n: number; latest: number }
    return `${row.n}:${row.latest}`
  } catch {
    return null
  }
}
// limit: a refused request is not asked of git again for 3 minutes unless the indexed roots changed; revisit-when: a folder gains a repository inside that window
const REFUSAL_MEMORY_MS = 3 * 60_000
// Per requested folder: when a refusal expires, and the indexed-roots stamp it was made under.
const refusedRequests = new Map<string, { untilMs: number; rootsStamp: string }>()
// Per requested root: consecutive git timeouts (timeouts).
const listingStreaks = new Map<string, { timeouts: number; dropLogged: boolean }>()
// limit: 256 repositories per counter, oldest evicted; revisit-when: more than 256 repos stall at once
const GIT_TIMEOUT_TRACKED_REPOS = 256
// limit: six budget cuts in a row with no saved cursor drop a request; revisit-when: resume needs no cursor
const NO_PROGRESS_CUT_DROP_AFTER = 6
/** limit: indexed folders swept for one request below an unindexed top level; revisit-when: a monorepo reports more indexed packages than this left unswept. */
const MAX_SWEEPS_PER_REQUEST = 4
// Per listing key: consecutive budget cuts that saved no resume point.
const cutsWithoutProgress = new Map<string, number>()

// limit: the fifth failed sweep of one project in a row, counted on disk, drops its request; revisit-when: failures there are transient for longer
const FAILED_SWEEP_DROP_AFTER = 5

function failedTriesPath(dir: string): string {
  return `${reconcileRequestPathFor(dir)}.tries`
}

// limit: the wait after a failed sweep is 30 s, doubling per failure (30, 60, 120, 240 s: five tries span 7.5 minutes); revisit-when: a lock outlasts that
const FAILED_SWEEP_FIRST_WAIT_MS = 30_000

// A stored not-before further out than the longest wait is a clock that moved, and holds nothing.
const FAILED_SWEEP_MAX_WAIT_MS = FAILED_SWEEP_FIRST_WAIT_MS * 2 ** FAILED_SWEEP_DROP_AFTER

interface FailedTry {
  readonly n: number
  readonly notBeforeMs: number
}

// The failed-try counts, per requested directory, kept on disk so a restarted daemon continues the count; an unreadable file counts as empty.
function readFailedTries(dir: string): Record<string, FailedTry> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(failedTriesPath(dir), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, FailedTry> = {}
    for (const [k, v] of Object.entries(parsed)) {
      // A bare number is the count an older build wrote: no wait is stored with it.
      if (typeof v === 'number' && Number.isInteger(v) && v > 0) out[k] = { n: v, notBeforeMs: 0 }
      else if (typeof v === 'object' && v !== null) {
        const { n, notBeforeMs } = v as Record<string, unknown>
        if (typeof n === 'number' && Number.isInteger(n) && n > 0) out[k] = { n, notBeforeMs: typeof notBeforeMs === 'number' && Number.isFinite(notBeforeMs) ? notBeforeMs : 0 }
      }
    }
    return out
  } catch {
    return {}
  }
}

function heldUntilMs(entry: FailedTry | undefined, nowMs: number): boolean {
  return entry !== undefined && entry.notBeforeMs > nowMs && entry.notBeforeMs - nowMs <= FAILED_SWEEP_MAX_WAIT_MS
}

function writeFailedTries(dir: string, tries: Record<string, FailedTry>): void {
  try {
    if (Object.keys(tries).length === 0) fs.rmSync(failedTriesPath(dir), { force: true })
    else fs.writeFileSync(failedTriesPath(dir), JSON.stringify(tries))
  } catch {
    // Best effort: a count that is not saved restarts at zero, which retries more and never loses a request.
  }
}

function requestKey(dir: string, projectDir: string): string {
  return `${dir}\u0000${projectDir}`
}

function sweepKey(dir: string, root: string): string {
  return `${dir}\u0000${foldPath(path.resolve(root))}`
}

// A project whose sweeps keep finding nothing is swept less often: each empty sweep doubles its window up to SWEEP_MAX_QUIET_INTERVAL_MS. Nothing but the sweep's own result lengthens it, and a named edit, a branch change or a sweep that queued something shortens it back. A user command (`index`, `reconcile`) never reaches this window: it runs its own sweep. Commands that read the index heal the files they show (healStaleIndex and the stale-read repair queue the file they just found stale, whether or not a hook named it), so none relies on the short window to find a change no hook named. limit: a project quiet for 2 minutes waits 2 minutes between sweeps; revisit-when: a reader is found that depends on a sweep inside that window.
export const SWEEP_MAX_QUIET_INTERVAL_MS = 120_000

interface QuietWindow {
  windowMs: number
  mark: string
}

const quietWindows = new Map<string, QuietWindow>()

function windowMsFor(key: string): number {
  return quietWindows.get(key)?.windowMs ?? SWEEP_MIN_INTERVAL_MS
}

/** Ends a project's longer window, for a named edit: the next sweep is spaced by the base window again. */
export function resetSweepWindow(dir: string, root: string): void {
  const key = sweepKey(dir, root)
  if (!quietWindows.delete(key)) return
  const deferred = deferredRequests.get(key)
  const last = lastSweptMs.get(key)
  if (deferred !== undefined && last !== undefined) deferred.dueMs = Math.min(deferred.dueMs, last + SWEEP_MIN_INTERVAL_MS)
}

function noteSweepResult(dir: string, root: string, queuedFiles: number, mark: string | null): void {
  const key = sweepKey(dir, root)
  if (queuedFiles > 0) {
    quietWindows.delete(key)
    return
  }
  // A repository whose mark cannot be read keeps the base window: a later change to it could not be told from no change.
  if (mark === null) {
    quietWindows.delete(key)
    return
  }
  quietWindows.set(key, { windowMs: Math.min(windowMsFor(key) * 2, SWEEP_MAX_QUIET_INTERVAL_MS), mark })
}

function sweptWithinWindow(dir: string, root: string, nowMs: number = Date.now()): boolean {
  const key = sweepKey(dir, root)
  const last = lastSweptMs.get(key)
  // A clock stepped backward makes the gap negative; that is an expired window, not a held one.
  if (last === undefined || nowMs < last) return false
  const quiet = quietWindows.get(key)
  // A branch change, or a mark git cannot give now (null never equals a stored mark), ends the longer window; the base window still bounds a burst.
  const current = quiet === undefined ? undefined : readGitMark(path.resolve(root))
  if (quiet !== undefined && current !== quiet.mark) {
    quietWindows.delete(key)
    return nowMs - last < SWEEP_MIN_INTERVAL_MS
  }
  return nowMs - last < windowMsFor(key)
}

function markSwept(dir: string, root: string, nowMs: number = Date.now()): void {
  lastSweptMs.set(sweepKey(dir, root), nowMs)
}

// Held until the window the root's last sweep opened has passed; one entry per root, so a burst leaves one pending sweep.
function deferSweep(dir: string, root: string, projectDir: string): void {
  const last = lastSweptMs.get(sweepKey(dir, root)) ?? Date.now()
  deferredRequests.set(sweepKey(dir, root), { dir, projectDir, dueMs: last + windowMsFor(sweepKey(dir, root)) })
}

function takeDueDeferredRequests(dir: string, nowMs: number = Date.now()): string[] {
  const due: string[] = []
  for (const [key, d] of deferredRequests) {
    if (d.dir === dir && d.dueMs <= nowMs) {
      due.push(d.projectDir)
      deferredRequests.delete(key)
    }
  }
  return due
}

// Keeps the newest GIT_TIMEOUT_TRACKED_REPOS counters: a set moves its key to the end of the map.
function setTimeoutCount<V>(entries: Map<string, V>, key: string, value: V): void {
  entries.delete(key)
  entries.set(key, value)
  for (const oldest of entries.keys()) {
    if (entries.size <= GIT_TIMEOUT_TRACKED_REPOS) break
    entries.delete(oldest)
  }
}

/** Sweep every project named in the reconcile-request file under `dir` against the index in `dir`'s global.db, enqueueing the files that drifted for the next drain cycle. Only a project indexed on purpose is swept (see indexed_roots.ts), the rule session start applies; a request whose directory git cannot place in a repository any more, or whose project was not indexed on purpose, is dropped with a line in the worker error log. A sweep that ran out of its budget puts its project back so the next cycle resumes at the saved cursor. Git runs without blocking the event loop, so a repository whose git hangs delays this sweep without freezing the event loop: signal handlers and timers keep running. Returns how many projects were swept. Never throws. */
export async function drainReconcileRequestsAsync(dir: string, outcome?: { busy: number; queued: number; held?: number }, clock: number | (() => number) = Date.now): Promise<number> {
  // Read at each use, so a window counts from the end of a slow sweep; a number is a fixed clock for a caller that injects one.
  const now = typeof clock === 'function' ? clock : (): number => clock
  drainCycle += 1
  let claimed: string | null
  try {
    claimed = claimReconcileRequests(dir)
  } catch {
    return 0
  }
  let requested: string[] = []
  if (claimed !== null) {
    try {
      requested = parseReconcileRequests(fs.readFileSync(claimed, 'utf8'))
    } catch {
      // Left in place: the next cycle claims it again.
      return 0
    }
  }
  // Requests the rate bound held back come back here once their window has passed, so they are swept without another request arriving.
  requested = [...new Set([...takeDueDeferredRequests(dir, now()), ...requested])]
  // An empty claim still falls through to its removal below: returning here would leave it, and claimReconcileRequests hands a leftover claim back before any new request.
  if (requested.length === 0 && claimed === null) return 0
  const dbPath = path.join(dir, 'global.db')
  const requeue: string[] = []
  const failedThisDrain = new Set<string>()
  const failedTries = fs.existsSync(failedTriesPath(dir)) ? readFailedTries(dir) : {}
  let triesChanged = false
  const seenRoots = new Set<string>()
  let swept = 0
  let busy = 0
  let held = 0
  let queued = 0
  // Forced after each step that made progress, so the heartbeat's age is bounded by one git call's own timeout and not by the sweep's length: stopWorker and reclaimStalePidFile judge a daemon by that age, and a sweep over many slow repositories outran the 60 s window and left a live daemon looking dead. Forced because the throttled write is gated on the wall clock, which a step does not reliably outlast.
  const progressed = (): void => writeDrainHeartbeat(dir, true)
  // Read once per drain, and only when a refusal is remembered, so a drain with nothing to compare adds no query.
  const rootsStamp = refusedRequests.size > 0 ? indexedRootsStamp(dbPath) : null
  // A refusal that ends a run of git timeouts is not remembered: git's answer was unreliable until now, so the next request asks again.
  const refuse = (projectDir: string, message: string, remember: boolean): void => {
    logOutcome(dir, projectDir, message)
    const stamp = remember ? indexedRootsStamp(dbPath) : null
    if (stamp !== null) setTimeoutCount(refusedRequests, requestKey(dir, projectDir), { untilMs: now() + REFUSAL_MEMORY_MS, rootsStamp: stamp })
  }
  for (const projectDir of requested) {
    // A request whose last sweep failed waits out its own spacing; the others in this drain go on.
    if (heldUntilMs(failedTries[projectDir], now())) {
      failedThisDrain.add(projectDir)
      requeue.push(projectDir)
      continue
    }
    // A folder refused a moment ago, with no root recorded since, is refused again without a git call or a second log line.
    const refused = refusedRequests.get(requestKey(dir, projectDir))
    if (refused !== undefined) {
      if (rootsStamp !== null && rootsStamp === refused.rootsStamp && now() < refused.untilMs) continue
      refusedRequests.delete(requestKey(dir, projectDir))
    }
    try {
      // A repository this worker already resolved and swept inside the window needs no git call to know it is held back.
      const known = rootOfRequest.get(requestKey(dir, projectDir))
      if (known !== undefined && sweptWithinWindow(dir, known, now())) {
        deferSweep(dir, known, projectDir)
        requeue.push(projectDir)
        continue
      }
      const retry = gitTimeoutRetry.get(requestKey(dir, projectDir))
      if (retry !== undefined && drainCycle < retry.retryAtCycle) {
        // Waiting out a spacing is pending, not busy: counting it busy made the loop sleep 0 ms and spend the spaced retries in a burst.
        held++
        requeue.push(projectDir)
        continue
      }
      const top = await runGitAsyncLazy(['rev-parse', '--show-toplevel'], { cwd: projectDir, timeoutMs: 5000 })
      progressed()
      // Git did not answer within 5 s: held for a retry, or dropped at the cap. A gone directory is dropped.
      if (top.unfinished && fs.existsSync(projectDir)) {
        const failures = (retry?.failures ?? 0) + 1
        // Per requested directory: at the cap the count stays, so each new request gets one attempt.
        if (failures >= GIT_TIMEOUT_DROP_AFTER) {
          setTimeoutCount(gitTimeoutRetry, requestKey(dir, projectDir), { failures, retryAtCycle: drainCycle })
          if (failures === GIT_TIMEOUT_DROP_AFTER) logOutcome(dir, projectDir, `dropped after ${GIT_TIMEOUT_DROP_AFTER} consecutive git failures to answer`)
          continue
        }
        const waitCycles = Math.min(2 ** (failures - 1), GIT_TIMEOUT_BACKOFF_CAP_CYCLES)
        setTimeoutCount(gitTimeoutRetry, requestKey(dir, projectDir), { failures, retryAtCycle: drainCycle + waitCycles + 1 })
        busy++
        requeue.push(projectDir)
        logOutcome(dir, projectDir, `git did not answer in time, retrying after ${waitCycles} more cycle${waitCycles === 1 ? '' : 's'}`)
        continue
      }
      // An answer, even a refusal, ends the streak; only a git that did not answer keeps it.
      if (!top.unfinished) gitTimeoutRetry.delete(requestKey(dir, projectDir))
      const repoRoot = top.exitCode === 0 ? top.stdout.trim() : ''
      // Outside git, a folder indexed with `index --walk` is swept by the same bounded walk; any other folder git does not know is dropped.
      const walk = repoRoot === ''
      let targets: string[]
      if (walk) {
        const walked = fs.existsSync(dbPath) ? nearestIndexedRoot(projectDir, dbPath) : undefined
        if (walked === undefined || fs.existsSync(path.join(walked, '.git'))) {
          refuse(projectDir, 'dropped, git names no repository there', retry === undefined)
          continue
        }
        targets = [walked]
      } else {
        targets = [repoRoot]
      }
      // Several requested directories can sit in one repository (a subdirectory and its top-level); one sweep covers them all.
      let perPackage = false
      if (!walk && !isIndexedRoot(repoRoot, dbPath) && !isIndexedSubmodule(repoRoot, dbPath)) {
        // `index` run inside a package records the package: a request that names a package (or a folder in it) sweeps that package alone, and one for the top level sweeps the indexed folders below it, the ones swept longest ago first, up to a bound. The folders it leaves go back as requests of their own.
        const own = nearestIndexedRoot(projectDir, dbPath)
        const all = indexedRootsUnder(repoRoot, dbPath)
        // An indexed root above this repository (the project a submodule sits in) holds no package of it, so only a root among those below counts as the request's own.
        const named = own === undefined ? undefined : all.find((r) => foldPath(r) === foldPath(own))
        const below = named !== undefined ? [named] : all.sort((a, b) => (lastSweptMs.get(sweepKey(dir, a)) ?? -Infinity) - (lastSweptMs.get(sweepKey(dir, b)) ?? -Infinity))
        if (below.length === 0) {
          refuse(projectDir, `dropped, ${repoRoot} was not indexed on purpose`, retry === undefined)
          continue
        }
        perPackage = true
        targets = below.slice(0, MAX_SWEEPS_PER_REQUEST)
        if (below.length > targets.length) {
          const left = below.slice(targets.length)
          logOutcome(dir, projectDir, `${below.length} indexed folders under ${repoRoot}, ${targets.length} swept, left for a later request: ${left.join(', ')}`)
          requeue.push(...left)
        }
      }
      // Keyed by the folder swept: two packages of one repository are two sweeps, and one folder asked for twice is swept once.
      targets = targets.filter((t) => !seenRoots.has(foldPath(path.resolve(t))))
      if (targets.length === 0) continue
      for (const t of targets) seenRoots.add(foldPath(path.resolve(t)))
      if (targets.length === 1) rootOfRequest.set(requestKey(dir, projectDir), targets[0] as string)
      else rootOfRequest.delete(requestKey(dir, projectDir))
      for (const root of targets) {
        if (sweptWithinWindow(dir, root, now())) {
          // A package comes back as its own request, so one still in its window never holds back the rest of the top level's.
          const again = perPackage ? root : projectDir
          deferSweep(dir, root, again)
          requeue.push(again)
          continue
        }
        // Read before the listing, so a switch during it leaves a stamp the next start does not trust.
        const gitMark = walk ? null : readGitMark(path.resolve(root))
        // The mark a quiet sweep stores is this one: a commit reached while the sweep runs must end the longer window, not be noted as swept.
        const markBeforeSweep = walk ? readGitMark(path.resolve(root)) : gitMark
        let listing: TrackedFilesResult
        try {
          listing = walk ? { files: (await import('./walk_index.js')).collectWalkIndexFiles(root), timedOut: false } : await listTrackedFilesAsync(root, { includeUntracked: true })
        } catch (e) {
          // A git listing that threw goes to the retry below; only a walk refused as `index --walk` refuses it is dropped, since retrying would refuse it again.
          if (!walk) throw e
          logOutcome(dir, projectDir, `dropped, ${root} cannot be walked: ${e instanceof Error ? e.message : String(e)}`)
          continue
        }
        if (walk && listing.files.length === 0) {
          logOutcome(dir, projectDir, `dropped, ${root} holds no files to walk`)
          continue
        }
        progressed()
        const result = reconcileProjectWith({ cwd: root, dbPath, queueDir: dir, gitMark }, listing)
        progressed()
        swept++
        queued += result.enqueued
        const listingKey = requestKey(dir, root)
        const prior = listingStreaks.get(listingKey)
        const timeouts = result.gitTimedOut ? (prior?.timeouts ?? 0) + 1 : 0
        if (timeouts === 0) listingStreaks.delete(listingKey)
        const dropped = timeouts >= GIT_TIMEOUT_DROP_AFTER && !result.budgetExhausted
        if (timeouts > 0) setTimeoutCount(listingStreaks, listingKey, { timeouts, dropLogged: prior?.dropLogged === true || dropped })
        if (dropped) {
          // The window still bounds how often a hung repository is listed again.
          markSwept(dir, root, now())
          if (prior?.dropLogged !== true) logOutcome(dir, projectDir, `dropped after ${timeouts} consecutive git failures to answer listing the files of ${root}`)
          continue
        }
        // A budget cut that saved no resume point is no progress; the sixth in a row drops the request.
        const cuts = result.budgetExhausted && !result.cursorSaved ? (cutsWithoutProgress.get(listingKey) ?? 0) + 1 : 0
        if (cuts > 0) cutsWithoutProgress.set(listingKey, cuts)
        else cutsWithoutProgress.delete(listingKey)
        if (cuts >= NO_PROGRESS_CUT_DROP_AFTER) {
          cutsWithoutProgress.delete(listingKey)
          logOutcome(dir, projectDir, `dropped after ${NO_PROGRESS_CUT_DROP_AFTER} consecutive budget cuts that saved no progress, sweeping ${root}`)
          continue
        }
        // A listing git did not finish found no new files, so the request is not spent: it is retried later.
        if (result.budgetExhausted || result.gitTimedOut) busy++
        // A budget-cut sweep continues next cycle; a git timeout retries only once the window has passed.
        if (result.budgetExhausted || result.gitTimedOut) requeue.push(root)
        if (!result.budgetExhausted) {
          markSwept(dir, root, now())
          if (!result.gitTimedOut) noteSweepResult(dir, root, result.enqueued, markBeforeSweep)
        }
        logOutcome(dir, projectDir, `swept ${root}: ${result.scanned} scanned, ${result.enqueued} queued${result.gitTimedOut ? ', git did not answer in time listing the files, retrying after the sweep window' : result.budgetExhausted ? ', budget spent, continuing next cycle' : ''}`)
      }
    } catch (e) {
      logOutcome(dir, projectDir, `failed: ${e instanceof Error ? e.message : String(e)}`)
      // A sweep that threw (lock held, disk full) is not spent: the request goes back, up to a count that survives a restart.
      const tries = (failedTries[projectDir]?.n ?? 0) + 1
      failedThisDrain.add(projectDir)
      triesChanged = true
      if (tries >= FAILED_SWEEP_DROP_AFTER) {
        delete failedTries[projectDir]
        logOutcome(dir, projectDir, `gave up after ${FAILED_SWEEP_DROP_AFTER} failed tries, the request is dropped`)
      } else {
        failedTries[projectDir] = { n: tries, notBeforeMs: now() + FAILED_SWEEP_FIRST_WAIT_MS * 2 ** (tries - 1) }
        requeue.push(projectDir)
      }
    }
  }
  for (const projectDir of requested) {
    if (!failedThisDrain.has(projectDir) && failedTries[projectDir] !== undefined) {
      delete failedTries[projectDir]
      triesChanged = true
    }
  }
  if (triesChanged) writeFailedTries(dir, failedTries)
  // A held request is requeued once per cycle, so the file keeps one line per held repository while its window runs.
  const refused: string[] = []
  for (const root of new Set(requeue)) {
    let reason: string
    try {
      if (appendReconcileRequest(dir, root)) continue
      reason = 'the queue file did not take the line'
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    }
    refused.push(root)
    logOutcome(dir, root, `requeue failed, its line is not back in the queue file: ${reason}`)
  }
  // Removed only after every sweep has run and every held request is back in the queue file, so a kill mid-sweep or a refused put-back leaves the claim for the next cycle (a sweep is idempotent) rather than losing the requests it named.
  if (claimed !== null) {
    if (refused.length > 0) {
      // Only the refused lines stay, so a request that was put back is not also kept here and the claim never grows; if this write fails too the whole claim stays, which is wasted work but not lost work.
      try {
        atomicWriteText(claimed, refused.map((root) => `${JSON.stringify(root)}\n`).join(''))
      } catch {
        // The claim is unchanged: the new text goes to a temp file first, so a full disk cannot empty it.
      }
    } else {
      try {
        fs.rmSync(claimed, { force: true })
      } catch {
        try {
          fs.renameSync(claimed, `${claimed}.corrupt-${Date.now()}`)
        } catch {
          // Both failed: the next cycle sweeps the same projects again, which is wasted work but not lost work.
        }
      }
    }
  }
  // Only a sweep that went back for another cycle is work; queued files are counted apart in outcome.queued.
  if (outcome) {
    outcome.busy = busy
    outcome.held = held
    outcome.queued = queued
  }
  return swept
}
