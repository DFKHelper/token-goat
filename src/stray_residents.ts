/** This install's token-goat residents: ends the strays; builds the doctor rows for the live ones. */

import * as fs from 'node:fs'
import { readAllProcesses, type ProcessInfo, type ProcessListFailure } from './cli_doctor_process.js'
import { decideOutcome, type Identity, type KillFacts, type KillOutcome } from './kill_verdict.js'
import { formatBytes } from './purge.js'
import { displaySafeText } from './paths.js'
import type { DoctorResult } from './doctor_result.js'
import { formatAge } from './skill_cache.js'
import { type CommandLineQuery, hasInstallIdToken, type InstallIdRead, isResidentCommand, isResidentOfInstall, lineReaderAsQuery, ownsDataDir, ownsInstallId, PROCESS_QUERY_TIMEOUT_MS, queryProcessCommandLine, queryProcessRssBytes, queryProcessStartTime, readInstallId, residentLauncherOf, terminateProcessTree, zombiePids, type ResidentKind } from './resident_process.js'
import { daemonEntryScript, pidAlive } from './worker_lifecycle.js'
import { resolveMaxLifetimeMs, resolveMaxRssBytes } from './worker.js'

/** What `upgrade` (and `doctor --fix`, through performUpgrade) ends: both resident kinds, since both hold the replaced files open. */
export const UPGRADE_RESIDENT_KINDS: readonly ResidentKind[] = ['worker', 'hook-server']

export interface RetireOptions {
  /** Which resident processes to end. */
  readonly kinds: readonly ResidentKind[]
  /** This install's id; null when unknown. Another id: left alone; no id: unconfirmed. */
  readonly installId: string | null
  /** When set, only residents whose argv names this exact data directory are eligible. */
  readonly dataDir?: string
  /** Reads one pid's start time at signal time; it must equal the one the table read recorded. */
  readonly readStartTime?: (pid: number) => string | null
  /** The pid the pid file names at signal time: that worker is kept, never ended. Defaults to none. */
  readonly pidFileWorker?: () => number | null
  /** Pids to leave alone: the daemon the pid file names, which the caller has just stopped on purpose. */
  readonly skip?: readonly number[]
  /** When set, only these pids may be signalled: a resident that appeared after the caller read the table is never ended. */
  readonly candidates?: readonly number[]
  /** Total time the sequential kill calls may take before the rest are left alone; defaults to the one-call bound, resident_process.ts::PROCESS_QUERY_TIMEOUT_MS. */
  readonly deadlineMs?: number
  /** Reads one pid's command line, just before that pid is signalled; a pid whose line no longer matches is left alone. Defaults to the real query on Windows, where a kill list can run for seconds and the OS may reuse a pid meanwhile, and to none elsewhere, where a signal follows the second list at once. */
  readonly readCommandLine?: (pid: number) => string | null
  /** The same read as a three-way answer, which tells a pid that is gone from a query that failed (the failed one is reported as unconfirmed, never ended); takes precedence over `readCommandLine`, whose null always reads as gone. */
  readonly queryCommandLine?: (pid: number) => CommandLineQuery
}

export interface RetireReport {
  /** Pids that are gone. */
  readonly retired: readonly number[]
  /** Pids that matched and are still alive after every signal. */
  readonly survivors: readonly number[]
  /** Pids that matched but were not signalled because the total deadline had passed; they are survivors too. */
  readonly notTried?: readonly number[]
  /** Why the process list could not be read, when it could not; nothing was ended then. */
  readonly unreadable?: string
  /** Pids that may be residents of this install but whose command line the system hides (an elevated node process asked from a normal shell), or whose re-read just before its kill failed: never signalled, and counted neither as ended nor as absent. */
  readonly unconfirmed?: readonly number[]
  /** Part of `unconfirmed` with no `--install-id` (predates them, or `claimed`): only the user can stop it. */
  readonly legacy?: readonly number[]
  /** Part of `legacy` the Copilot bridge claimed with `--claim-worker`: no install id, never signalled. */
  readonly claimed?: readonly number[]
}

/** How long a POSIX process may take to leave after SIGTERM before it is killed: the daemon's own SIGTERM drain is 5 s (worker.ts SIGTERM_DRAIN_TIMEOUT_MS), plus a margin. */
const TERM_GRACE_MS = 8_000

/** How long a process may take to disappear after SIGKILL. */
const KILL_GRACE_MS = 2_000

const POLL_MS = 50

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The pids of `pids` that are running: signal 0 succeeds for a zombie too, which has exited and only awaits its parent's wait(), so those do not count. */
function running(pids: readonly number[], cheapOnly: boolean): number[] {
  const up = pids.filter(pidAlive)
  const dead = new Set(zombiePids(up, cheapOnly))
  return up.filter((pid) => !dead.has(pid))
}

/** The pids of `pids` still alive once `graceMs` has passed. A pid that is not our child has no exit event to wait on, so this polls the OS; the bound only stops a wait on a process that will not die. */
async function stillAlive(pids: readonly number[], graceMs: number): Promise<number[]> {
  const end = Date.now() + graceMs
  let alive = running(pids, true)
  while (alive.length > 0 && Date.now() < end) {
    await pause(POLL_MS)
    alive = running(alive, true)
  }
  return running(alive, false)
}

/** A node process whose list row carries no command line: Windows reports that for a process the caller may not inspect (cli_doctor_process.ts::readWindowsProcesses maps a missing CommandLine to ''), and a daemon of this install is a node process. Other rows with no command line (System, Registry) are no candidates. */
export function hidesItsCommandLine(p: { name: string; commandLine: string }): boolean {
  return p.commandLine.trim() === '' && /^node(?:\.exe)?$/i.test(p.name)
}

interface MatchingPids {
  readonly pids: number[]
  /** The start time each of `pids` had in this table read; the signal re-reads it and must see the same one. */
  readonly starts: Map<number, string>
  /** Candidates this process cannot judge: see {@link RetireReport.unconfirmed}. */
  readonly hidden: number[]
  /** The residents of this install whose command line names no install id; each is also in `hidden`. */
  readonly legacy: number[]
  readonly claimed: number[]
}

/** This install's running residents of `opts.kinds` with start times; hidden or id-less ones are hidden. */
function matchingPids(opts: RetireOptions): MatchingPids | string {
  const table = readAllProcesses()
  if (!Array.isArray(table)) return (table as { reason: string }).reason
  const entry = daemonEntryScript()
  const skip = new Set([process.pid, ...(opts.skip ?? [])])
  // The install id proves ownership; the optional argv data-dir narrows this run to one worker store.
  const others = table.filter((p) => !skip.has(p.processId) && (opts.candidates === undefined || opts.candidates.includes(p.processId)))
  const residents = others.filter((p) =>
    (opts.dataDir === undefined || ownsDataDir(p.commandLine, opts.dataDir)) && (
      isResidentOfInstall(p.commandLine, entry, opts.kinds) ||
      (opts.installId !== null && isResidentCommand(p.commandLine, opts.kinds) && ownsInstallId(p.commandLine, opts.installId))
    ))
  const owned = residents.filter((p) => opts.installId !== null && ownsInstallId(p.commandLine, opts.installId))
  const ours = owned.filter((p) => p.startTime !== undefined && p.startTime !== '')
  const starts = new Map<number, string>()
  for (const p of ours) starts.set(p.processId, p.startTime ?? '')
  const legacy = residents.filter((p) => isResidentOfInstall(p.commandLine, entry, opts.kinds) && !hasInstallIdToken(p.commandLine))
  const unjudgeable = [...owned.filter((p) => !ours.includes(p)), ...legacy]
  const claimed = legacy.filter((p) => p.commandLine.split(/\s+/).includes('--claim-worker'))
  // A hidden node process cannot be tied to a specific data directory. Keep it unconfirmed for install-wide sweeps, but never let it fail a scoped stop.
  const hidden = opts.dataDir === undefined ? others.filter(hidesItsCommandLine) : []
  return { pids: ours.map((p) => p.processId), starts, hidden: [...hidden, ...unjudgeable].map((p) => p.processId), legacy: legacy.map((p) => p.processId), claimed: claimed.map((p) => p.processId) }
}

/** Who a pid's fresh line says it is: 'ours' by id, 'unknown' if unreadable or id-less, else other. */
function identityOfLine(latest: CommandLineQuery, opts: RetireOptions, entry: string): Identity {
  if (latest.status === 'gone') return 'exited'
  if (latest.status === 'failed' || latest.commandLine.trim() === '') return 'unknown'
  if (opts.installId !== null && isResidentCommand(latest.commandLine, opts.kinds) && ownsInstallId(latest.commandLine, opts.installId)) return 'ours'
  if (!isResidentOfInstall(latest.commandLine, entry, opts.kinds)) return 'reused'
  if (opts.installId !== null && ownsInstallId(latest.commandLine, opts.installId)) return 'ours'
  return hasInstallIdToken(latest.commandLine) ? 'reused' : 'unknown'
}

/** 'ours' only when the re-read start time equals the recorded one; 'unknown' if either is missing. */
function startIdentity(now: string | null, recorded: string | undefined): Identity {
  if (now === null || recorded === undefined || recorded === '') return 'unknown'
  return now === recorded ? 'ours' : 'reused'
}

/** Who *pid* is in a fresh list: 'ours' for a resident of `opts.kinds`, 'unknown' when unreadable or hidden. */
// 'reused' when something else still runs under the number; 'exited' when nothing does.
function identityIn(fresh: MatchingPids | string, pid: number): Identity {
  if (typeof fresh === 'string') return 'unknown'
  if (fresh.pids.includes(pid)) return 'ours'
  if (fresh.hidden.includes(pid)) return 'unknown'
  return running([pid], false).length > 0 ? 'reused' : 'exited'
}

/** Ends every running resident process of this install matching `opts.kinds` except this one, with its children. Windows: `taskkill /T /F`. POSIX: SIGTERM, then SIGKILL for whatever is still alive after the grace, chosen from a fresh process list so a pid the OS reused in the meantime is never killed. */
export async function retireStrayResidents(opts: RetireOptions): Promise<RetireReport> {
  const listed = matchingPids(opts)
  if (typeof listed === 'string') return { retired: [], survivors: [], unreadable: listed }
  if (listed.pids.length === 0) return { retired: [], survivors: [], unconfirmed: listed.hidden, legacy: listed.legacy, claimed: listed.claimed }
  // The first list can be seconds old when the table is large or the machine slow, and the OS may have reused a listed pid since: signal only the pids a second list, taken right before, still shows as ours.
  const confirmed = matchingPids(opts)
  if (typeof confirmed === 'string') return { retired: [], survivors: [], unreadable: confirmed }
  const found = listed.pids.filter((pid) => confirmed.pids.includes(pid))
  // Each Windows kill is bounded per call; the total is bounded too, since hundreds of daemons were seen.
  const deadline = Date.now() + (opts.deadlineMs ?? PROCESS_QUERY_TIMEOUT_MS)
  // One decideOutcome per pid. A pid the second list hid is unconfirmed; one it dropped is never signalled.
  const facts = new Map<number, KillFacts>()
  for (const pid of confirmed.hidden) facts.set(pid, { signalled: false, deadlinePassed: false, latest: 'unknown', aliveAfter: true })
  for (const pid of listed.pids) {
    if (found.includes(pid)) continue
    // Past the deadline no table is read: the pid is reported as not tried.

    // The found pids below are handled the same way.
    if (Date.now() >= deadline) {
      facts.set(pid, { signalled: false, deadlinePassed: true, latest: 'unknown', aliveAfter: true })
      continue
    }
    const latest = identityIn(confirmed, pid)
    facts.set(pid, { signalled: false, deadlinePassed: false, latest, aliveAfter: latest !== 'exited' })
  }
  // The second list can be seconds old by the time a later pid's turn comes: a pid the OS reused since is not ours, so its own command line is read again right before its kill.
  const recheck = opts.queryCommandLine ?? (opts.readCommandLine !== undefined ? lineReaderAsQuery(opts.readCommandLine) : queryProcessCommandLine)
  const readStart = opts.readStartTime ?? queryProcessStartTime
  const starts = listed.starts
  const entry = daemonEntryScript()
  const signalled: number[] = []
  for (const pid of found) {
    if (Date.now() >= deadline) {
      facts.set(pid, { signalled: false, deadlinePassed: true, latest: 'ours', aliveAfter: true })
      continue
    }
    const latest = recheck(pid)
    // A failed query or hidden line is no evidence, not a stranger: skip only a pid that is gone or reused.
    const byLine = identityOfLine(latest, opts, entry)
    // The pid is neither signalled nor dropped from the report; reuse is what this re-read exists for.
    const seen: Identity = byLine === 'ours' ? startIdentity(readStart(pid), starts.get(pid)) : byLine
    if (seen !== 'ours') {
      facts.set(pid, { signalled: false, deadlinePassed: false, latest: seen, aliveAfter: seen !== 'exited' })
      continue
    }
    // The pid file names its worker at signal time: that daemon is the live one, kept without a report line.
    if (opts.pidFileWorker?.() === pid) continue
    terminateProcessTree(pid, process.platform === 'win32')
    signalled.push(pid)
    facts.set(pid, { signalled: true, deadlinePassed: false, latest: 'ours', aliveAfter: true })
  }
  let remaining = await stillAlive(signalled, process.platform === 'win32' ? KILL_GRACE_MS : TERM_GRACE_MS)
  // A pid reused after an earlier end is neither ended nor a survivor; its liveness is read once here.

  // So waiting for the others never waits on it.
  const notOurs: number[] = []
  if (remaining.length > 0 && process.platform !== 'win32') {
    const again = matchingPids(opts)
    const mine = typeof again === 'string' ? [] : remaining.filter((pid) => again.pids.includes(pid))
    // Once an earlier end has waited, the list above is stale: each later pid is judged again right before its signal.
    let waited = false
    for (const pid of mine) {
      // Past the deadline after a wait a pid is left alone; otherwise it is judged below.
      if (waited && Date.now() >= deadline) continue
      // The first pid is judged on the list read just before; a later one on a fresh read. Both need the recorded start time too.
      const fresh = waited ? identityIn(matchingPids(opts), pid) : identityIn(again, pid)
      const identity = fresh === 'ours' ? startIdentity(readStart(pid), starts.get(pid)) : fresh
      // Gone at re-check: not signalled; stillAlive below drops it from remaining, so it counts as ended.
      if (identity !== 'ours') {
        facts.set(pid, { signalled: true, deadlinePassed: false, latest: identity, aliveAfter: true })
        if (identity === 'reused' && running([pid], false).length > 0) notOurs.push(pid)
        continue
      }
      if (opts.pidFileWorker?.() === pid) continue
      // Past the deadline: SIGKILL the pid's group, then the pid; this branch reads no process table itself.
      if (Date.now() >= deadline) {
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
          // limit: a pid reused after re-judge is not caught; revisit-when: pidfd or start-time check exists
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            // Not a group leader (or the group is gone): signal the pid itself.
            try {
              process.kill(pid, 'SIGKILL')
            } catch {
              // Gone or refused: the liveness check below reads which, and keeps a live pid as a survivor.
            }
          }
        }
      } else {
        terminateProcessTree(pid, true)
        waited = true
      }
    }
    // Not shown as ours here (reused in the TERM grace, or unreadable): judged after, never signalled.
    for (const pid of remaining.filter((candidate) => !mine.includes(candidate))) {
      const identity = identityIn(again, pid)
      facts.set(pid, { signalled: true, deadlinePassed: false, latest: identity, aliveAfter: true })
      if (identity === 'reused') notOurs.push(pid)
    }
    remaining = await stillAlive(remaining.filter((pid) => !notOurs.includes(pid)), KILL_GRACE_MS)
  }
  const outcomes = new Map<KillOutcome, number[]>()
  for (const [pid, fact] of facts) {
    const aliveAfter = fact.signalled ? remaining.includes(pid) || notOurs.includes(pid) : fact.aliveAfter
    const outcome = decideOutcome({ ...fact, aliveAfter })
    outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), pid])
  }
  const notTried = outcomes.get('notTried') ?? []
  const unconfirmed = outcomes.get('unconfirmed') ?? []
  return { retired: outcomes.get('retired') ?? [], survivors: [...(outcomes.get('survivor') ?? []), ...notTried], notTried, unconfirmed, legacy: unconfirmed.filter((pid) => confirmed.legacy.includes(pid)), claimed: unconfirmed.filter((pid) => confirmed.claimed.includes(pid)) }
}

/** The notice for a process list that could not be read: nothing was ended, and the reason is shown. */
export function unreadableNotice(reason: string): string {
  return `Stray check: could not list processes; no stray was ended (${displaySafeText(reason)}).`
}

/** Hint text for ending one pid by hand (PowerShell on Windows); nothing is signalled here. */
function handStopCommand(pid: number): string {
  return process.platform === 'win32' ? `with Stop-Process -Id ${pid} -Force` : `with kill ${pid}`
}

/** One line saying what {@link retireStrayResidents} did, or null when it found nothing to say. */
export function describeRetirement(report: RetireReport): string | null {
  const parts: string[] = []
  if (report.unreadable !== undefined) parts.push(unreadableNotice(report.unreadable))
  if (report.retired.length > 0) parts.push(`Ended ${report.retired.length} other token-goat background process${report.retired.length === 1 ? '' : 'es'} of this install (pid ${report.retired.join(', ')}).`)
  const skipped = report.notTried ?? []
  const failed = report.survivors.filter((pid) => !skipped.includes(pid))
  if (failed.length > 0) parts.push(`Could not end pid ${failed.join(', ')}; end ${failed.length === 1 ? 'it' : 'them'} yourself before upgrading.`)
  if (skipped.length > 0) parts.push(`Stopped ending processes at the time limit; pid ${skipped.join(', ')} ${skipped.length === 1 ? 'was' : 'were'} left running, end ${skipped.length === 1 ? 'it' : 'them'} yourself before upgrading.`)
  const legacyAll = report.legacy ?? []
  const claimed = report.claimed ?? []
  const legacy = legacyAll.filter((pid) => !claimed.includes(pid))
  const hidden = (report.unconfirmed ?? []).filter((pid) => !legacyAll.includes(pid))
  if (claimed.length > 0) parts.push(`Left running: pid ${claimed.join(', ')} ${claimed.length === 1 ? 'was' : 'were'} claimed by the Copilot bridge (--claim-worker), which carries no install id, so ${claimed.length === 1 ? 'it was' : 'they were'} not ended; stop ${claimed.length === 1 ? 'it' : 'them'} yourself before upgrading.`)
  if (legacy.length > 0) parts.push(`Left running: pid ${legacy.join(', ')} ${legacy.length === 1 ? 'was' : 'were'} started before install ids, so ${legacy.length === 1 ? 'it' : 'they'} cannot be told from another install's and ${legacy.length === 1 ? 'was' : 'were'} not ended; stop ${legacy.length === 1 ? 'it' : 'them'} yourself before upgrading ${legacy.map(handStopCommand).join(' and ')}.`)
  if (hidden.length > 0) parts.push(`Could not tell whether pid ${hidden.join(', ')} ${hidden.length === 1 ? 'is a' : 'are'} token-goat background process${hidden.length === 1 ? '' : 'es'}: the system hides its command line (an elevated process) or reading it failed, so ${hidden.length === 1 ? 'it was' : 'they were'} not ended; end ${hidden.length === 1 ? 'it' : 'them'} yourself before upgrading if ${hidden.length === 1 ? 'it is' : 'they are'} one.`)
  return parts.length === 0 ? null : parts.join(' ')
}

/** The process table: a read list, the reason the read failed, or 'skipped' when --fast does not read it. */
export type ResidentTable = readonly ProcessInfo[] | ProcessListFailure | 'skipped'

export interface ResidentRow {
  pid: number
  ageMs: number | null
  bundle: string
}

/** An unattributed process; `either` when a hidden command line may be a worker or a hook server. */
interface UnjudgedResident {
  pid: number
  kind: ResidentKind | 'either'
}

export interface ResidentListing {
  workers: ResidentRow[]
  hookServers: ResidentRow[]
  unjudged: UnjudgedResident[]
}

export interface ResidentRowInput {
  table: ResidentTable
  install: InstallIdRead
  nowMs: number
  maxLifetimeMs: number
  maxRssBytes: number
  rssOf: (pid: number) => number | null
  bundleExists: (bundle: string) => boolean
}

const WORKER = 'Worker limits'
const HOOK = 'Hook server residents'
const SKIPPED = 'not checked in --fast mode; run doctor without --fast to read the process table'

/** Splits a process table into this install's residents; an unproven owner is unjudged, never ours. */
export function listInstallResidents(table: readonly ProcessInfo[], install: InstallIdRead, nowMs: number): ResidentListing {
  const listing: ResidentListing = { workers: [], hookServers: [], unjudged: [] }
  for (const p of table) {
    if (hidesItsCommandLine(p)) {
      listing.unjudged.push({ pid: p.processId, kind: 'either' })
      continue
    }
    const resident = residentLauncherOf(p.commandLine)
    if (resident === null) continue
    if (!hasInstallIdToken(p.commandLine)) {
      listing.unjudged.push({ pid: p.processId, kind: resident.kind })
      continue
    }
    if (install.status !== 'ok' || !ownsInstallId(p.commandLine, install.id)) continue
    if (p.startTime === undefined || p.startTime === '') {
      listing.unjudged.push({ pid: p.processId, kind: resident.kind })
      continue
    }
    const startMs = Date.parse(p.startTime)
    const row: ResidentRow = { pid: p.processId, ageMs: Number.isNaN(startMs) ? null : Math.max(0, nowMs - startMs), bundle: resident.launcher }
    if (resident.kind === 'worker') listing.workers.push(row)
    else listing.hookServers.push(row)
  }
  return listing
}

/** The two resident rows of one doctor run; an unreadable or empty list reads unknown, never none. */
export function checkResidentRows(input: ResidentRowInput): DoctorResult[] {
  const { table, install } = input
  if (table === 'skipped') return [skippedRow(WORKER), skippedRow(HOOK)]
  if (install.status === 'unknown') return unknownRows(`the install id cannot be read (${displaySafeText(install.reason)})`)
  if ('reason' in table) return unknownRows(`the process list could not be read (${displaySafeText(table.reason)})`)
  if (table.length === 0) return unknownRows('the process list came back empty')
  const listing = listInstallResidents(table, install, input.nowMs)
  const unjudged = summarizeUnjudged(listing.unjudged)
  return [workerRow(listing.workers, input, unjudged), hookServerRow(listing.hookServers, input, unjudged)]
}

/** The resident rows for a doctor run, judged against the limits in effect now and this host's probes. */
export function residentDoctorRows(table: ResidentTable, dataDir: string): DoctorResult[] {
  return checkResidentRows({
    table,
    install: readInstallId(dataDir),
    nowMs: Date.now(),
    maxLifetimeMs: resolveMaxLifetimeMs(),
    maxRssBytes: resolveMaxRssBytes(),
    rssOf: queryProcessRssBytes,
    bundleExists: (bundle) => fs.existsSync(bundle),
  })
}

function skippedRow(name: string): DoctorResult {
  return { name, status: 'ok', message: SKIPPED }
}

function unknownRows(reason: string): DoctorResult[] {
  const message = `unknown: ${reason}, so this install's residents were not judged`
  return [
    { name: WORKER, status: 'warn', message },
    { name: HOOK, status: 'warn', message },
  ]
}

function unjudgedNote(pids: readonly number[]): string {
  if (pids.length === 0) return ''
  const count = pids.length === 1 ? '1 process' : `${pids.length} processes`
  return `; ${count} not judged (pid ${pids.join(', ')}): command line hidden or no --install-id, so not counted as this install's`
}

/** What the unjudged processes of one run say: their note, and which resident kinds they might still be. */
interface UnjudgedSummary {
  note: string
  mayBeWorker: boolean
  mayBeHook: boolean
}

function summarizeUnjudged(found: readonly UnjudgedResident[]): UnjudgedSummary {
  return {
    note: unjudgedNote(found.map((u) => u.pid)),
    mayBeWorker: found.some((u) => u.kind !== 'hook-server'),
    mayBeHook: found.some((u) => u.kind !== 'worker'),
  }
}

function workerRow(workers: readonly ResidentRow[], input: ResidentRowInput, unjudged: UnjudgedSummary): DoctorResult {
  if (workers.length === 0) {
    const message = unjudged.mayBeWorker
      ? `unknown: cannot confirm that no worker of this install is running${unjudged.note}`
      : `no worker of this install is running${unjudged.note}`
    return { name: WORKER, status: unjudged.mayBeWorker ? 'warn' : 'ok', message }
  }
  const reports = workers.map((w) => judgeWorker(w, input))
  return {
    name: WORKER,
    status: reports.some((r) => r.over) || unjudged.mayBeWorker ? 'warn' : 'ok',
    message: `${reports.map((r) => r.text).join('; ')}${unjudged.note}`,
  }
}

function judgeWorker(worker: ResidentRow, input: ResidentRowInput): { over: boolean; text: string } {
  const rss = input.rssOf(worker.pid)
  const age = worker.ageMs === null ? 'age unknown' : `age ${formatAge(worker.ageMs)}`
  const memory = rss === null ? 'memory unknown' : `memory ${formatBytes(rss)}`
  const head = `pid ${worker.pid}, ${age}, ${memory}`
  const breaches: string[] = []
  if (worker.ageMs !== null && worker.ageMs > input.maxLifetimeMs) breaches.push(`past TG_WORKER_MAX_LIFETIME_MS (${formatAge(input.maxLifetimeMs)})`)
  if (rss !== null && rss > input.maxRssBytes) breaches.push(`past TG_WORKER_MAX_RSS_BYTES (${formatBytes(input.maxRssBytes)})`)
  if (breaches.length > 0) return { over: true, text: `${head}: ${breaches.join(' and ')}; it retires once it is idle` }
  const verdict = worker.ageMs === null || rss === null ? 'no breach in the values read; a value was unknown' : 'within both limits'
  return { over: false, text: `${head}: ${verdict}` }
}

function hookServerRow(servers: readonly ResidentRow[], input: ResidentRowInput, unjudged: UnjudgedSummary): DoctorResult {
  if (servers.length === 0) {
    const message = unjudged.mayBeHook
      ? `unknown: cannot confirm that no hook server of this install is running${unjudged.note}`
      : `none running${unjudged.note}`
    return { name: HOOK, status: unjudged.mayBeHook ? 'warn' : 'ok', message }
  }
  const gone = servers.filter((s) => !input.bundleExists(s.bundle))
  const described = servers.map((s) => {
    const age = s.ageMs === null ? 'age unknown' : `age ${formatAge(s.ageMs)}`
    const stale = gone.includes(s) ? ' (bundle file gone: stale)' : ''
    return `pid ${s.pid}, ${age}, bundle ${displaySafeText(s.bundle)}${stale}`
  })
  return { name: HOOK, status: gone.length > 0 || unjudged.mayBeHook ? 'warn' : 'ok', message: `${described.join('; ')}${unjudged.note}` }
}
