/** Ends the token-goat resident processes of this install that no pid file or reachable hook server names any more, and every other worker and hook server running this launcher under any data directory. A 2.9.30 worker daemon never exits on idle, and a reclaimed pid-file slot never signalled the daemon it replaced, so those daemons piled up with nothing left that could stop them: `worker stop` and `upgrade` act only on the pid-file pid and on hook servers that answer. The match is by command line (see resident_process.ts), against the process table doctor already reads. */

import * as path from 'node:path'
import { readAllProcesses } from './cli_doctor_process.js'
import { decideOutcome, type Identity, type KillFacts, type KillOutcome } from './kill_verdict.js'
import { displaySafeText } from './paths.js'
import { type CommandLineQuery, isResidentOfInstall, lineReaderAsQuery, PROCESS_QUERY_TIMEOUT_MS, queryProcessCommandLine, residentDataDir, sameDataDir, terminateProcessTree, zombiePids, type ResidentKind } from './resident_process.js'
import { daemonEntryScript, pidAlive } from './worker_lifecycle.js'

/** What `upgrade` (and `doctor --fix`, through performUpgrade) ends: both resident kinds, since both hold the replaced files open. */
export const UPGRADE_RESIDENT_KINDS: readonly ResidentKind[] = ['worker', 'hook-server']

export interface RetireOptions {
  /** Which resident processes to end. */
  readonly kinds: readonly ResidentKind[]
  /** With a dataDir, only a resident naming it is ours; another is left alone, none is unconfirmed. */
  readonly dataDir?: string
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
function hidesItsCommandLine(p: { name: string; commandLine: string }): boolean {
  return p.commandLine.trim() === '' && /^node(?:\.exe)?$/i.test(p.name)
}

interface MatchingPids {
  readonly pids: number[]
  /** Candidates this process cannot judge: see {@link RetireReport.unconfirmed}. */
  readonly hidden: number[]
}

/** Data dir vs `opts.dataDir`: 'ours', 'elsewhere', 'unlabelled' (names none); no dataDir means ours. */
function homeOf(cmd: string, opts: RetireOptions): 'ours' | 'elsewhere' | 'unlabelled' {
  if (opts.dataDir === undefined) return 'ours'
  const named = residentDataDir(cmd)
  // A relative or empty value resolves against the caller's cwd, so it names no home: unknown, never ours.
  if (named === null || !path.isAbsolute(named)) return 'unlabelled'
  return sameDataDir(named, opts.dataDir) ? 'ours' : 'elsewhere'
}

/** The pids of this install's resident processes of `opts.kinds` that are running now, other than this process and `opts.skip`, and apart from them the node processes whose command line is hidden; the reason instead when the process list cannot be read. */
function matchingPids(opts: RetireOptions): MatchingPids | string {
  const table = readAllProcesses()
  if (!Array.isArray(table)) return (table as { reason: string }).reason
  const entry = daemonEntryScript()
  const skip = new Set([process.pid, ...(opts.skip ?? [])])
  // Deliberately every token-goat resident that runs THIS launcher, whatever its TOKEN_GOAT_HOME: an upgrade replaces the files all of them run from, and on Windows they hold native modules open and block the replacement; they restart on demand.
  const others = table.filter((p) => !skip.has(p.processId) && (opts.candidates === undefined || opts.candidates.includes(p.processId)))
  const residents = others.filter((p) => isResidentOfInstall(p.commandLine, entry, opts.kinds))
  const unlabelled = residents.filter((p) => homeOf(p.commandLine, opts) === 'unlabelled')
  return { pids: residents.filter((p) => homeOf(p.commandLine, opts) === 'ours').map((p) => p.processId), hidden: [...others.filter(hidesItsCommandLine), ...unlabelled].map((p) => p.processId) }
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
  if (listed.pids.length === 0) return { retired: [], survivors: [], unconfirmed: listed.hidden }
  // The first list can be seconds old when the table is large or the machine slow, and the OS may have reused a listed pid since: signal only the pids a second list, taken right before, still shows as ours.
  const confirmed = matchingPids(opts)
  if (typeof confirmed === 'string') return { retired: [], survivors: [], unreadable: confirmed }
  const found = listed.pids.filter((pid) => confirmed.pids.includes(pid))
  // Each Windows kill is a taskkill up to the per-call bound; past one bound in total the rest go unwaited.

  // The list reached hundreds of daemons in the field, which is why the total is bounded.
  const deadline = Date.now() + (opts.deadlineMs ?? PROCESS_QUERY_TIMEOUT_MS)
  // Every pid gets one outcome from decideOutcome, so no list can disagree with another.

  // A pid hidden in the later list is unconfirmed.

  // A pid the first list showed and the second dropped has changed: never signalled, never retired.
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
  const entry = daemonEntryScript()
  const signalled: number[] = []
  for (const pid of found) {
    if (Date.now() >= deadline) {
      facts.set(pid, { signalled: false, deadlinePassed: true, latest: 'ours', aliveAfter: true })
      continue
    }
    const latest = recheck(pid)
    // A failed query or hidden line is no evidence, not a stranger: skip only a pid that is gone or reused.

    // The pid is neither signalled nor dropped from the report; reuse is what this re-read exists for.
    const home = latest.status === 'found' && isResidentOfInstall(latest.commandLine, entry, opts.kinds) ? homeOf(latest.commandLine, opts) : 'not-resident'
    const seen: Identity = latest.status === 'gone' ? 'exited' : latest.status === 'failed' || latest.commandLine.trim() === '' ? 'unknown' : home === 'ours' ? 'ours' : home === 'unlabelled' ? 'unknown' : 'reused'
    if (seen !== 'ours') {
      facts.set(pid, { signalled: false, deadlinePassed: false, latest: seen, aliveAfter: seen !== 'exited' })
      continue
    }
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
      if (waited) {
        // Past the deadline no table is read: a later pid is left alone, not judged on a stale list.
        if (Date.now() >= deadline) continue
        const identity = identityIn(matchingPids(opts), pid)
        // Gone at re-check: not signalled; stillAlive below drops it from remaining, so it counts as ended.
        if (identity !== 'ours') {
          facts.set(pid, { signalled: true, deadlinePassed: false, latest: identity, aliveAfter: true })
          if (identity === 'reused' && running([pid], false).length > 0) notOurs.push(pid)
          continue
        }
      }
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
  return { retired: outcomes.get('retired') ?? [], survivors: [...(outcomes.get('survivor') ?? []), ...notTried], notTried, unconfirmed: outcomes.get('unconfirmed') ?? [] }
}

/** One line saying what {@link retireStrayResidents} did, or null when it found nothing to say. */
export function describeRetirement(report: RetireReport): string | null {
  const parts: string[] = []
  if (report.unreadable !== undefined) parts.push(`Could not read the process list (${displaySafeText(report.unreadable)}), so other token-goat background processes were not looked for.`)
  if (report.retired.length > 0) parts.push(`Ended ${report.retired.length} other token-goat background process${report.retired.length === 1 ? '' : 'es'} of this install, whatever their data directory (pid ${report.retired.join(', ')}).`)
  const skipped = report.notTried ?? []
  const failed = report.survivors.filter((pid) => !skipped.includes(pid))
  if (failed.length > 0) parts.push(`Could not end pid ${failed.join(', ')}; end ${failed.length === 1 ? 'it' : 'them'} yourself before upgrading.`)
  if (skipped.length > 0) parts.push(`Stopped ending processes at the time limit; pid ${skipped.join(', ')} ${skipped.length === 1 ? 'was' : 'were'} left running, end ${skipped.length === 1 ? 'it' : 'them'} yourself before upgrading.`)
  const hidden = report.unconfirmed ?? []
  if (hidden.length > 0) parts.push(`Could not tell whether pid ${hidden.join(', ')} ${hidden.length === 1 ? 'is a' : 'are'} token-goat background process${hidden.length === 1 ? '' : 'es'}: the system hides its command line (an elevated process) or reading it failed, so ${hidden.length === 1 ? 'it was' : 'they were'} not ended; end ${hidden.length === 1 ? 'it' : 'them'} yourself before upgrading if ${hidden.length === 1 ? 'it is' : 'they are'} one.`)
  return parts.length === 0 ? null : parts.join(' ')
}
