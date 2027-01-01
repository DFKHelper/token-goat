import type { ChildProcess } from 'node:child_process'

import { pidOfListingLine, processLinesCarrying } from './process_listing.js'
import { type CommandLineQuery, commandLineOf, queryProcessCommandLine, terminateOwnedTree, terminateProcessTree } from '../../src/resident_process.js'

/** The command line of a token-goat worker daemon: `node <launcher> --worker-daemon`, the flag as its own argument. Looser than isResidentOfInstall on purpose, so a daemon whose launcher is spelled another way (realpath, 8.3 name) is still found; no vitest worker or test child carries the flag. */
export const isWorkerDaemonCommandLine = (commandLine: string): boolean => /(?:^|\s)--worker-daemon(?:\s|["']|$)/.test(commandLine)

/** The command line of a token-goat hook server: `node <launcher> hook-server run`. */
export const isHookServerCommandLine = (commandLine: string): boolean => /(?:^|\s)hook-server\s+run(?:\s|["']|$)/.test(commandLine)

/** How killIfCommandLine signals and reads. `readCommandLine` defaults to the real query and exists so a test can stand in for a failed one: its null means the query failed, never that the process is gone. */
export interface KillOptions {
  signal?: NodeJS.Signals
  tree?: boolean
  readCommandLine?: (pid: number) => string | null
  /** Evidence from outside the command line that `pid` is ours (see tiedToHandles). It stands in only for a command line that could not be read: a line that reads back and is not `isOurs` is still a stranger. */
  tied?: (pid: number) => boolean
}

/** A `tied` predicate for pids this test spawned: true while a handle still holds that pid and has neither exited nor been signalled. A handle cannot name a reused number, so it is proof the command-line read is not. */
export const tiedToHandles = (children: Iterable<ChildProcess>): ((pid: number) => boolean) => {
  const held = [...children]
  return (pid) => held.some((c) => c.pid === pid && c.exitCode === null && c.signalCode === null)
}

/** Stands a test's `readCommandLine` seam in for the query: a line is a found process, and a null is a failed query, since the seam cannot report a gone process. */
function seamQuery(line: string | null): CommandLineQuery {
  return line === null ? { status: 'failed' } : { status: 'found', commandLine: line }
}

/** Ends `pid` only while its command line, read right now, satisfies `isOurs`; returns whether it signalled. SIGKILL by default, or `signal`; with `tree` the whole tree goes (taskkill /T /F on Windows, the process group elsewhere). A recorded pid is a claim, not proof: the OS hands a freed number to the next process it starts, and on Windows a kill is TerminateProcess(handle, 1), so an unchecked kill of a pid that has already exited ends whatever holds the number now (a freshly forked vitest worker reports "Worker exited unexpectedly with exit code 1"). A process that is gone has no command line and is left alone. A null read also means the query failed (a spawn error, a nonzero exit, a timeout, empty output), which says nothing about whose process it is: when the pid still answers a signal-0 probe and `tied` vouches for it from outside the command line it is ended anyway, and otherwise this throws instead of leaving a live process behind (a false failure is loud, an orphan is silent), never signalling a pid nothing ties to the caller. For a child this test spawned itself, call kill() on its ChildProcess handle instead: that signals the process the handle holds, never a number. */
export function killIfCommandLine(pid: number, isOurs: (commandLine: string) => boolean, opts: KillOptions = {}): boolean {
  if (!isOwnedTarget(pid, isOurs, opts)) return false
  // A window remains between the read above and the signal below: the process can exit and its number be reused in it; only a ChildProcess handle closes that.
  if (opts.tree === true) return terminateProcessTree(pid, opts.signal !== 'SIGTERM')
  try {
    process.kill(pid, opts.signal ?? 'SIGKILL')
    return true
  } catch {
    return false
  }
}

/** Whether pid is ours under killIfCommandLine's rule: a readable command line must satisfy isOurs, and an unreadable one is ours only when tied vouches for a live pid, else this throws. */
function isOwnedTarget(pid: number, isOurs: (commandLine: string) => boolean, opts: KillOptions): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false
  const query = opts.readCommandLine === undefined ? queryProcessCommandLine(pid) : seamQuery(opts.readCommandLine(pid))
  if (query.status === 'gone') return false
  const commandLine = commandLineOf(query)
  if (commandLine !== null) return isOurs(commandLine)
  if (isGone(pid)) return false
  if (opts.tied?.(pid) !== true) throw new Error(`pid ${pid}: its command line could not be read and the process is still alive, so it cannot be told from ours and was left running`)
  return true
}

/** killIfCommandLine for a ChildProcess this process spawned: the same command-line check, then the owned verdict from its exit event, which the synchronous verdict cannot take. */
export async function killIfCommandLineOwned(child: ChildProcess, isOurs: (commandLine: string) => boolean, opts: KillOptions = {}): Promise<boolean> {
  if (child.pid === undefined || !isOwnedTarget(child.pid, isOurs, opts)) return false
  if (opts.tree === true) return terminateOwnedTree(child, opts.signal !== 'SIGTERM')
  return child.kill(opts.signal ?? 'SIGKILL')
}

/** killIfCommandLine for each pid: every pid is tried even when one throws, then the first failure is rethrown, so a cleanup loop neither skips the rest nor hides the one it could not decide. Returns how many it signalled. */
export function killAllIfCommandLine(pids: Iterable<number>, isOurs: (commandLine: string) => boolean, opts: KillOptions = {}): number {
  let signalled = 0
  let failure: unknown
  for (const pid of pids) {
    try {
      if (killIfCommandLine(pid, isOurs, opts)) signalled++
    } catch (err) {
      failure ??= err
    }
  }
  if (failure !== undefined) throw failure
  return signalled
}

/** What endRowProcesses looks for: `tagNeedle` is the tag every process the row meant to leave carries in its command line, `dirNeedle` the name of the row's own temporary directory, which the shells that start those processes carry in their arguments. `afterRead` runs after each read of the tagged list, before it is signalled, and exists so a test can start a process at the moment a sweep is between its read and its signal. */
export interface RowSweep {
  tagNeedle: string
  dirNeedle: string
  maxPasses?: number
  afterRead?: (pass: number) => void
}

/** Ends what one test row left running; returns how many processes it signalled. A shell the row started can still be alive here and start its tagged child after a single list was read (a bash fork that has not exec'd yet shows its parent's command line, and carries no tag either), so each pass ends the shells that carry the row directory first, then the tagged processes, and the next pass reads both lists again; it stops at the first pass that finds nothing, or after `maxPasses` (5 by default), and then throws if anything it was to end is still listed. A pid is signalled only while its command line, read right now, still carries the needle, so another row's or another run's process is never touched. */
export function endRowProcesses(sweep: RowSweep): number {
  return endRowsProcesses([sweep])
}

/** Ends what several rows left running in one sweep of the process table; returns the signal count. */
export function endRowsProcesses(sweeps: readonly RowSweep[]): number {
  if (sweeps.length === 0) return 0
  const passes = Math.max(...sweeps.map((sweep) => sweep.maxPasses ?? 5))
  const carriesDir = (line: string): boolean => sweeps.some((sweep) => line.includes(sweep.dirNeedle))
  const carriesTag = (line: string): boolean => sweeps.some((sweep) => line.includes(sweep.tagNeedle))
  let signalled = 0
  let failure: unknown
  for (let pass = 0; pass < passes; pass++) {
    // An empty needle matches all; a shell may start its tagged child late, so re-read when one was found.
    const table = processLinesCarrying('')
    const shells = listedPids(table, carriesDir)
    try {
      signalled += killAllIfCommandLine(shells, carriesDir, { tree: true })
    } catch (err) {
      failure ??= err
    }
    const tagged = listedPids(shells.length === 0 ? table : processLinesCarrying(''), carriesTag)
    for (const sweep of sweeps) sweep.afterRead?.(pass)
    try {
      signalled += killAllIfCommandLine(tagged, carriesTag, { tree: true })
    } catch (err) {
      failure ??= err
    }
    if (shells.length === 0 && tagged.length === 0) {
      if (failure !== undefined) throw failure
      return signalled
    }
  }
  const listing = processLinesCarrying('')
  const left = [...listedPids(listing, carriesDir), ...listedPids(listing, carriesTag)]
  if (failure !== undefined) throw failure
  if (left.length > 0) throw new Error(`the row sweep left processes running after ${passes} passes: ${left.join(', ')}`)
  return signalled
}

/** The pids in one listing whose command line matches, as processesCarrying filters them. */
function listedPids(table: readonly string[], matches: (line: string) => boolean): number[] {
  return table.filter(matches).map(pidOfListingLine)
}

/** True only when the OS says no such process; EPERM and anything else mean it is alive or undecidable. */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}
