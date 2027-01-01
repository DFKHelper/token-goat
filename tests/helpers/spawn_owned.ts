/** Runs a POSIX shell command to completion. When that run times out or is killed by a signal, it ends every process the run started, not only the shell it spawned, and its thrown error names what survived. Each run gets a fresh owner token in TG_SHARGV_OWNER, which every process it starts inherits, so the token finds a child whose parent was killed. A run that ends normally returns its result unchanged and takes no listing. */
import { type SpawnSyncOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { killAllIfCommandLine } from './kill_if_command_line.js'
import { processesCarrying, processLinesCarrying } from './process_listing.js'
import { noteRunStart, OWNER_VAR, reapOwned } from './shell_argv.js'

export interface OwnedRunOptions {
  /** The run's own directory: after a timeout, the last lines of its regular files go into the thrown error. */
  traceDir?: string
  /** On a timeout, return the result (its `error` is ETIMEDOUT) instead of throwing, once the whole tree is verified ended: no survivor, no failed sweep, no failed reap. Any other outcome still throws. A signal that is not a timeout still throws. */
  returnOnTimeout?: boolean
  /** A signal the caller ends its run with on purpose (for example a backstop that signals its own shell). A death by exactly this signal returns the result once the tree is verified ended, as `returnOnTimeout` does for a timeout; a death by any other signal still throws. POSIX reports a signal death here; Windows reports an exit status, so this never applies there. */
  expectSignal?: NodeJS.Signals
  /** Start the run without the owner token, so no sweep or reap can end its processes; the caller then checks each process's end itself, for a run whose cleanup process must end by its own rule. */
  untagged?: boolean
  /** Runs the command in place of spawnSync, for a row whose timeout must count from an event in the run rather than from its start. */
  run?: (shell: string, args: readonly string[], options: SpawnSyncOptions) => SpawnSyncReturns<string | Buffer>
}

const LISTING_TIMEOUT_MS = 30_000
const TAIL_FILES = 10
const TAIL_BYTES = 4096
const TAIL_LINES = 40

let listings = 0

/** How many process listings this helper has taken: a run that ends normally takes none, so a test can assert that by comparing the count before and after. */
export const ownedListingCount = (): number => listings

// Read from /proc where it exists, as the reaper does, and from `ps -E` elsewhere. The needle is composed inside the listing shell from the bare token: `ps -E` reports this shell's own argv, so a whole `OWNER=token` word handed to it would match the listing itself (and each forked loop of it).
const OWNED_PIDS_SCRIPT = [
  `needle="${OWNER_VAR}=$1"`,
  'if [ -r /proc/self/environ ]; then',
  '  for f in $(grep -lzxF -e "$needle" /proc/[0-9]*/environ 2>/dev/null); do p=${f#/proc/}; echo "${p%/environ}"; done',
  'else',
  '  ps -wwAE -o pid= -o command= | while read -r p rest; do case " $rest " in *" $needle "*) echo "$p" ;; esac; done',
  'fi',
].join('\n')

/** The argv of the listing shell: the bare token, never the `OWNER=token` word, which `ps` would report as this shell's own command line. */
export function ownedListingArgs(token: string): string[] {
  return ['-c', OWNED_PIDS_SCRIPT, 'owned-pids', token]
}

// One line per pid: parent, CPU ticks (utime + stime), start ticks and command line from /proc; ps where /proc is absent.
const EVIDENCE_SCRIPT = [
  'for p in "$@"; do',
  '  if [ -r "/proc/$p/stat" ]; then',
  '    st=$(cat "/proc/$p/stat" 2>/dev/null); set -- ${st##*) }',
  '    echo "pid=$p ppid=$2 cpu_ticks=$((${12} + ${13})) start_ticks=${20} cmd=$(tr "\\000" " " <"/proc/$p/cmdline" 2>/dev/null)"',
  '  else',
  '    echo "pid=$p $(ps -o ppid= -o time= -o lstart= -o command= -p "$p" 2>/dev/null)"',
  '  fi',
  'done',
].join('\n')

/** The pids on this host whose environment carries `TG_SHARGV_OWNER=token`. Throws when the listing fails, so a failed listing never reads as "nothing left". */
export function ownedPids(shell: string, token: string): number[] {
  const r = spawnSync(shell, ownedListingArgs(token), { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS, windowsHide: true })
  if (r.error || r.status !== 0) throw new Error(`the owned-process listing failed: ${r.error ? r.error.message : r.stderr}`)
  return r.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => Number(line))
}

/** The last lines of the newest regular files in `dir`, at most TAIL_FILES files of TAIL_BYTES each. Only files are opened: a FIFO, socket or device is never read, since reading a FIFO blocks. */
function fileTails(dir: string): string[] {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, mtimeMs: statSync(path.join(dir, entry.name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, TAIL_FILES)
  return files.map(({ name }) => `--- ${name} (last ${String(TAIL_LINES)} lines)\n${tailOf(path.join(dir, name))}`)
}

function tailOf(file: string): string {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').replace(/\n$/, '').split('\n')
    // A window that starts mid-file begins with a partial line, which is dropped.
    if (size > len) lines.shift()
    return lines.slice(-TAIL_LINES).join('\n')
  } finally {
    closeSync(fd)
  }
}

/** Evidence for each surviving pid, taken before anything is ended: parent, CPU ticks, start ticks and command line. Returns the failure text when the listing itself fails, so the thrown error still says what happened. */
function survivorLines(shell: string, pids: number[]): string {
  if (pids.length === 0) return 'no owned process survived to be listed'
  const r = spawnSync(shell, ['-c', EVIDENCE_SCRIPT, 'owned-evidence', ...pids.map(String)], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS, windowsHide: true })
  if (r.error || r.status !== 0) return `the survivor listing failed: ${r.error ? r.error.message : r.stderr}`
  return r.stdout.trim()
}

/** The errno code a failed spawn carries (ETIMEDOUT for a timeout), or undefined when it has none. */
function errnoCode(err: Error | undefined): string | undefined {
  return err && 'code' in err ? String(err.code) : undefined
}

function describeEnd(r: SpawnSyncReturns<string | Buffer>, timeoutMs: number | undefined): string {
  if (errnoCode(r.error) === 'ETIMEDOUT') return `timed out after ${String(timeoutMs)} ms`
  return `killed by signal ${String(r.signal)}`
}

/** Windows only. Node's timeout ends the shell it spawned and no child, and a child orphaned that way no longer carries the run's token where Git Bash can list it. Every script the run starts lives in its own directory, so a process whose command line names that directory belongs to the run. Ends those trees and returns what it saw (`ended`) and what is still there after (`left`). */
function sweepRunDir(traceDir: string | undefined): { ended: string[]; left: number[] } {
  if (traceDir === undefined || process.platform !== 'win32') return { ended: [], left: [] }
  const needle = traceDir.replace(/\\/g, '/')
  const ended = processLinesCarrying(needle)
  killAllIfCommandLine(
    ended.map((line) => Number(line.split(/\s+/)[0])),
    (commandLine) => commandLine.includes(needle),
    { tree: true },
  )
  return { ended, left: processesCarrying(needle) }
}

/** Ends every process of a run whose hook threw, and returns what went wrong while doing it. */
function endThrownRun(shell: string, token: string, traceDir: string | undefined): string[] {
  const failed: string[] = []
  try {
    const { left } = sweepRunDir(traceDir)
    if (left.length > 0) failed.push(`run-directory processes left after the sweep: ${left.join(', ')}`)
  } catch (err) {
    failed.push(`the run-directory sweep failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    const reaped = reapOwned(shell, token)
    if (reaped !== null) failed.push(`reap: ${reaped}`)
  } catch (err) {
    failed.push(`the reap threw: ${err instanceof Error ? err.message : String(err)}`)
  }
  return failed
}

/** Runs `shell args...` and returns its result unchanged when it ends by itself. On a timeout or a signal it lists the owned survivors with their evidence, ends them all, and throws naming the command, what survived, and the last lines of the run's files; with `returnOnTimeout`, a timeout whose tree is verified ended returns its result instead. */
export function spawnSyncOwned(shell: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding & OwnedRunOptions): SpawnSyncReturns<string>
export function spawnSyncOwned(shell: string, args: readonly string[], options?: SpawnSyncOptions & OwnedRunOptions): SpawnSyncReturns<Buffer>
export function spawnSyncOwned(shell: string, args: readonly string[], options: SpawnSyncOptions & OwnedRunOptions = {}): SpawnSyncReturns<string | Buffer> {
  const token = randomBytes(16).toString('hex')
  const { traceDir, returnOnTimeout, expectSignal, untagged, run = spawnSync, ...spawnOptions } = options
  const env: NodeJS.ProcessEnv = { ...(spawnOptions.env ?? process.env) }
  if (untagged === true) delete env[OWNER_VAR]
  else env[OWNER_VAR] = token
  noteRunStart(token)
  let r: SpawnSyncReturns<string | Buffer>
  try {
    r = run(shell, args, { ...spawnOptions, env })
  } catch (err) {
    // A run hook that throws may already have started processes, so they are ended before the error goes on.
    listings += 1
    const failed = endThrownRun(shell, token, traceDir)
    if (failed.length > 0 && err instanceof Error) err.message += `\ncleanup after the run threw: ${failed.join('; ')}`
    throw err
  }
  if (errnoCode(r.error) !== 'ETIMEDOUT' && r.signal === null) return r
  listings += 1
  const ended = describeEnd(r, spawnOptions.timeout)
  let swept: { ended: string[]; left: number[] } = { ended: [], left: [] }
  let sweepFailure: string | null = null
  try {
    swept = sweepRunDir(traceDir)
  } catch (err) {
    sweepFailure = `the run-directory sweep failed: ${err instanceof Error ? err.message : String(err)}`
  }
  let evidence: string
  let leftover: number[] = []
  let reapFailure: string | null
  try {
    evidence = survivorLines(shell, ownedPids(shell, token))
  } catch (err) {
    evidence = `the owned-process listing failed: ${err instanceof Error ? err.message : String(err)}`
  }
  try {
    reapFailure = reapOwned(shell, token)
  } catch (err) {
    reapFailure = `the reap threw: ${err instanceof Error ? err.message : String(err)}`
  }
  try {
    leftover = ownedPids(shell, token)
  } catch (err) {
    reapFailure = `${reapFailure ?? ''} ${err instanceof Error ? err.message : String(err)}`.trim()
  }
  const verifiedEnded = reapFailure === null && leftover.length === 0 && swept.left.length === 0 && sweepFailure === null
  const expectedEnd = (returnOnTimeout === true && errnoCode(r.error) === 'ETIMEDOUT') || (expectSignal !== undefined && r.signal === expectSignal)
  if (expectedEnd && verifiedEnded) return r
  const tails = traceDir === undefined ? [] : fileTails(traceDir)
  const lines = [
    `spawnSyncOwned: ${shell} ${args.join(' ')} ${ended}${r.error ? ` (${r.error.message})` : ''}`,
    `owned processes before the reap:\n${evidence}`,
    leftover.length === 0 ? 'owned processes left after the reap: none' : `owned processes left after the reap: ${leftover.join(', ')}`,
  ]
  // The survivors the reap could not end, named with their own evidence (parent, state, command line) so a failure on a host without the row's evidence still says what stayed.
  if (leftover.length > 0) {
    let leftEvidence: string
    try {
      leftEvidence = survivorLines(shell, leftover)
    } catch (err) {
      leftEvidence = `the survivor listing failed: ${err instanceof Error ? err.message : String(err)}`
    }
    lines.push(`evidence for the survivors left after the reap:\n${leftEvidence}`)
  }
  if (swept.ended.length > 0) lines.push(`run-directory processes ended (Windows):\n${swept.ended.join('\n')}`)
  if (swept.left.length > 0) lines.push(`run-directory processes left after the sweep: ${swept.left.join(', ')}`)
  if (sweepFailure !== null) lines.push(sweepFailure)
  if (reapFailure !== null) lines.push(`reap: ${reapFailure}`)
  if (tails.length > 0) lines.push(`run files:\n${tails.join('\n')}`)
  throw new Error(lines.join('\n'))
}
