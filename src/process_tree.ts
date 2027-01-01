// Ending a spawned command means ending everything it started. A child's own kill reaches only the shell it signals, so a command like `find / ...` or a test runner started through that shell kept running after the timeout fired, reparented to init, for as long as it liked. The child stays in this process's own process group unless the caller starts it `detached` (POSIX), which makes it lead a group of its own (so a group-wide kill by whatever launched token-goat reaches it only in the first case); either way its tree is ended by freezing and then killing the process table's descendants of it (POSIX, `ps`) or with `taskkill /T` (Windows) while the child is still alive. Not covered: a SIGKILL or TerminateProcess of token-goat itself runs no handler here, so a child started before that is left running (the fix for that is native, PR_SET_PDEATHSIG on Linux and a kill-on-close Job Object on Windows, and is not part of this module), and when that SIGKILL lands during the freeze walk the tree is left stopped instead of running; on Windows `taskkill /T` snapshots the tree with no freeze, so a command that is forking while it is ended can still slip a child out ahead of the kill there; a descendant that already left the tree by being reparented before the kill (its shell exited first); and, on POSIX, a descendant that changed its parent pid by other means.
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { decideOutcome, type Identity, type KillOutcome } from './kill_verdict.js'
import { nativeProcessRows, splitQueryBudget } from './native_process_query.js'
import { HELPER_TIMEOUT_MS, psBinary, stillRunning, type TreeEndSeam } from './process_gone.js'
import { OWNER_TOKEN_VAR } from './resident_process.js'
import { powerShellTextQueryArgs, windowsPowerShellPath } from './windows_powershell.js'

export type { TreeEndSeam } from './process_gone.js'

// At most 64 passes, each reading the process table (ps, or /proc); a pass finding nothing new ends the walk.
const MAX_FREEZE_PASSES = 64

// The signals that end a CLI run from outside. SIGHUP is the terminal closing; on Windows Node emulates it for a console close, and SIGTERM is never delivered there.
const OWNER_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** The outcome of ending a tree: `ok` is false only when a live tree could not be ended with certainty, with the reason in `note`. */
export interface KillResult {
  ok: boolean
  note?: string
}

function taskkillPath(): string {
  // Only an absolute root counts: a relative one makes the spawn resolve against the working directory.
  const root = [process.env['SystemRoot'], process.env['windir']].find((candidate) => candidate !== undefined && path.win32.isAbsolute(candidate)) ?? 'C:\\Windows'
  return path.join(root, 'System32', 'taskkill.exe')
}

/** The process table as parent pid to child pids, or null when `ps` cannot list it. `-A -o pid=,ppid=` is accepted by procps (Linux) and by the BSD `ps` on macOS. */
function childrenByParent(): ProcessTable | null {
  const ps = psBinary()
  if (ps === null) return null
  const run = (columns: string) => spawnSync(ps, ['-A', '-o', columns], { encoding: 'utf8', timeout: HELPER_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  // A ps without the lstart column (BusyBox) fails the first run; the second lists the tree without start times.
  let listed = run('pid=,ppid=,lstart=')
  if (listed.status !== 0) listed = run('pid=,ppid=')
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return null
  const children = new Map<number, number[]>()
  const starts = new Map<number, string>()
  for (const line of listed.stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)(?:\s+(\S.*))?$/.exec(line.trimEnd())
    if (row === null) continue
    const pid = Number(row[1])
    const ppid = Number(row[2])
    const start = (row[3] ?? '').trim().replace(/\s+/g, ' ')
    if (start !== '') starts.set(pid, start)
    const siblings = children.get(ppid)
    if (siblings === undefined) children.set(ppid, [pid])
    else siblings.push(pid)
  }
  return { children, starts }
}

/** The process table as parent pid to child pids, and each pid's start time as ps prints it (absent when ps gave none). */
interface ProcessTable {
  readonly children: Map<number, number[]>
  readonly starts: ReadonlyMap<number, string>
}

function descendantsOf(root: number, table: Map<number, number[]>): number[] {
  const found: number[] = []
  const queue = [root]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of table.get(next) ?? []) {
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

/** Why *signal* did not reach *pid*, or undefined when it did or the process was already gone (ESRCH, which is what the walk is for). */
function signalPid(pid: number, signal: NodeJS.Signals): string | undefined {
  try {
    process.kill(pid, signal)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ESRCH' ? undefined : (code ?? 'unknown error')
  }
  return undefined
}

/** End *pid* and everything it started. The caller must know *pid* is a live child of its own: a pid that has already exited may belong to an unrelated process by now, and this never falls back to signalling a bare pid after the walk failed. POSIX: the root is stopped first, then every descendant the process table shows is stopped, pass after pass until a pass finds none new, and only then is the whole set killed. A stopped process cannot fork and its children are not reparented, so a tree that is forking while it is ended (make -j, a shell loop) cannot grow or lose members behind the walk; killing in the same pass instead would let the children of an already-killed process escape to init. When `ps` is unavailable only the root is killed and the result says the descendants were not reached. Windows: `taskkill /T /F`, which also ends the root; a non-zero status is reported, never retried with a bare pid kill. On POSIX a root that refuses a signal for any reason but being gone (EPERM) is reported as a failure too. */
export function killProcessTree(pid: number | undefined, seam: TreeEndSeam = {}): KillResult {
  // Never pid 1 or this process: a tree kill from either takes down what must keep running.
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return { ok: true }
  if (process.platform === 'win32') {
    const result = spawnSync(taskkillPath(), ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: HELPER_TIMEOUT_MS, killSignal: 'SIGKILL' })
    // Whatever taskkill answered, the tree counts as ended only once the root is observed gone.
    const survivors = stillRunning([pid], seam)
    if (survivors.length === 0) return { ok: true }
    const status = result.status === null ? (result.error?.message ?? 'no status') : `status ${result.status}`
    return { ok: false, note: `taskkill ended with ${status}, and pid ${survivors.join(', ')} still running` }
  }
  signalPid(pid, 'SIGSTOP')
  let rootFailure: string | undefined
  const frozen = [pid]
  const known = new Set(frozen)
  let note: string | undefined
  let settled = false
  let lastTable: ProcessTable | null = null
  // The start time each member had when it was stopped; a member without one can never be proven the same process later.
  const startAtStop = new Map<number, string>()
  for (let pass = 0; pass < MAX_FREEZE_PASSES && !settled; pass++) {
    const table = childrenByParent()
    if (table === null) {
      note = 'the process table could not be listed, so only the shell was killed'
      settled = true
      break
    }
    lastTable = table
    settled = true
    for (const d of descendantsOf(pid, table.children)) {
      if (known.has(d)) continue
      known.add(d)
      frozen.push(d)
      const start = table.starts.get(d)
      if (start !== undefined) startAtStop.set(d, start)
      signalPid(d, 'SIGSTOP')
      settled = false
    }
  }
  if (!settled) note = `the tree was still growing after ${MAX_FREEZE_PASSES} passes, so it was killed as found`
  // Deepest first, root last; every member is stopped, so the order only matters for tidiness. A member is killed only if the last listing, taken just before, still shows it under the root: one that left the table or was reparented is not proven ours.
  const proven = new Set(lastTable === null ? [] : descendantsOf(pid, lastTable.children))
  const signalled: number[] = []
  const unproven: number[] = []
  const resumed: number[] = []
  for (const p of [...frozen].reverse()) {
    if (p !== pid && !proven.has(p)) {
      unproven.push(p)
      // Never killed; resumed only when the last listing shows the same start time it had when it was stopped, so a reused pid gets nothing.
      const stoppedAt = startAtStop.get(p)
      if (stoppedAt !== undefined && lastTable?.starts.get(p) === stoppedAt && signalPid(p, 'SIGCONT') === undefined) resumed.push(p)
      continue
    }
    signalled.push(p)
    const failure = signalPid(p, 'SIGKILL')
    if (p === pid) rootFailure = failure
  }
  // Frozen members: proven ones were killed; an unproven one is never killed, is resumed only on an unchanged start time, and is named.
  const survivors = stillRunning([...signalled, ...unproven], seam)
  const killedLeft = survivors.filter((p) => signalled.includes(p))
  const unprovenLeft = survivors.filter((p) => unproven.includes(p))
  if (killedLeft.length > 0) note = `${killedLeft.length === 1 ? 'pid' : 'pids'} ${killedLeft.join(', ')} still running after SIGKILL${note === undefined ? '' : `; ${note}`}`
  if (unprovenLeft.length > 0) note = `${unprovenLeft.length === 1 ? 'pid' : 'pids'} ${unprovenLeft.join(', ')} stopped but not proven ours, ${unprovenLeft.every((p) => resumed.includes(p)) ? 'resumed and not killed' : 'not killed'} and still running${note === undefined ? '' : `; ${note}`}`
  // The root's last signal decides: one that refused the stop but took the kill is ended. A root that refuses the kill (EPERM) is still running, so the caller must not read this as an ended tree.
  if (rootFailure !== undefined) note = `pid ${pid} could not be signalled (${rootFailure})${note === undefined ? '' : `; ${note}`}`
  return note === undefined ? { ok: true } : { ok: false, note }
}

/** Whether a /proc/<pid>/environ image carries *token* in its owner chain. */
export function environCarriesToken(environ: Buffer, token: string): boolean {
  if (!environ.includes(token)) return false
  const prefix = `${OWNER_TOKEN_VAR}=`
  for (const item of environ.toString('latin1').split('\0')) {
    if (item.startsWith(prefix) && item.slice(prefix.length).split(',').includes(token)) return true
  }
  return false
}

/** What ending a token's carriers reads and does: the pids carrying it (minus the ones already stopped), a fresh per-pid identity check (undefined when unreadable), and the signal. */
export interface TokenCarrierLookup {
  list: (token: string, already: ReadonlySet<number>) => number[] | null
  carries: (pid: number, token: string) => boolean | undefined
  signal: (pid: number, signal: NodeJS.Signals) => string | undefined
  /** The pid's start time as the platform prints it, undefined when unreadable; absent when the lookup cannot read one, so a pid it stopped is never resumed. */
  startOf?: (pid: number) => string | undefined
}

/** Whether /proc/<pid>/environ carries *token* right now; undefined when it cannot be read (gone, or another user's). */
function procCarries(pid: number, token: string): boolean | undefined {
  try {
    return environCarriesToken(fs.readFileSync(`/proc/${pid}/environ`), token)
  } catch {
    return undefined
  }
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks after boot), read after the last `)` because the command name may hold spaces; undefined when unreadable. */
function procStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1')
    return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]
  } catch {
    return undefined
  }
}

/** Pids whose `ps -E` row (env printed after argv) has the owner chain holding *token* as one element. */
export function psCarrierPids(listing: string, token: string): number[] {
  const key = `${OWNER_TOKEN_VAR}=`
  const found: number[] = []
  for (const line of listing.split('\n')) {
    const row = /^\s*(\d+)\s(.*)$/.exec(line)
    if (row === null) continue
    const [, pidText = '', rest = ''] = row
    for (const field of rest.split(/\s+/)) {
      if (field.startsWith(key) && field.slice(key.length).split(',').includes(token)) {
        found.push(Number(pidText))
        break
      }
    }
  }
  return found
}

/** One bounded `ps -E` listing (-A, or -p pid), or null when ps cannot run or exits non-zero. */
function psListing(selector: string[]): string | null {
  const ps = psBinary()
  if (ps === null) return null
  const listed = spawnSync(ps, [...selector, '-E', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: HELPER_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return null
  return listed.stdout
}

/** macOS owner-token lookup: `carries` re-reads a pid before each signal. */
function psTokenLookup(): TokenCarrierLookup {
  return {
    list: (token, already) => {
      const listing = psListing(['-A'])
      if (listing === null) return null
      return psCarrierPids(listing, token).filter((pid) => pid > 1 && pid !== process.pid && !already.has(pid))
    },
    carries: (pid, token) => {
      const listing = psListing(['-p', String(pid)])
      return listing === null ? undefined : psCarrierPids(listing, token).includes(pid)
    },
    signal: signalPid,
    startOf: (pid) => {
      const ps = psBinary()
      if (ps === null) return undefined
      const listed = spawnSync(ps, ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: HELPER_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true })
      const start = listed.status === 0 && typeof listed.stdout === 'string' ? listed.stdout.trim() : ''
      return start === '' ? undefined : start
    },
  }
}

/** Owner-token lookup for this platform: /proc on Linux, `ps -E` on macOS (no /proc there). */
function tokenLookup(): TokenCarrierLookup {
  return process.platform === 'darwin' ? psTokenLookup() : procLookup
}

/** Linux pids carrying *token* (via /proc). limit: scrubbed env; revisit-when: a job owner exists. */
function pidsCarryingToken(token: string, already: ReadonlySet<number>): number[] {
  const found: number[] = []
  let entries: string[]
  try {
    entries = fs.readdirSync('/proc')
  } catch {
    return found
  }
  for (const name of entries) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || already.has(pid)) continue
    if (procCarries(pid, token) === true) found.push(pid)
  }
  return found
}

const procLookup: TokenCarrierLookup = { list: pidsCarryingToken, carries: procCarries, signal: signalPid, startOf: procStart }

/** Stops, then kills, every process carrying *token*; unproven pids are named, never signalled. */
export function killTokenCarriers(token: string, io: TokenCarrierLookup = tokenLookup(), seam: TreeEndSeam = {}): KillResult {
  const stopped = new Set<number>()
  const startAtStop = new Map<number, string>()
  const resumed: number[] = []
  let lastFound: number[] = []
  let scanFailed = false
  for (let pass = 0; pass < MAX_FREEZE_PASSES; pass++) {
    const fresh = io.list(token, stopped)
    if (fresh === null) {
      scanFailed = true
      break
    }
    lastFound = fresh
    if (fresh.length === 0) break
    for (const pid of fresh) {
      if (io.carries(pid, token) !== true) continue
      stopped.add(pid)
      const start = io.startOf?.(pid)
      if (start !== undefined) startAtStop.set(pid, start)
      io.signal(pid, 'SIGSTOP')
    }
  }
  const killed: number[] = []
  const unproven: number[] = []
  for (const pid of stopped) {
    if (io.carries(pid, token) !== true) {
      unproven.push(pid)
      // Never killed; resumed only when its start time still equals the one read before it was stopped.
      const stoppedAt = startAtStop.get(pid)
      if (stoppedAt !== undefined && io.startOf?.(pid) === stoppedAt && io.signal(pid, 'SIGCONT') === undefined) resumed.push(pid)
      continue
    }
    io.signal(pid, 'SIGKILL')
    killed.push(pid)
  }
  // A stopped member not proven ours is never killed; it is resumed only on an unchanged start time, and named.
  const survivors = stillRunning(killed, seam)
  const notes: string[] = []
  if (unproven.length > 0) notes.push(`${unproven.length === 1 ? 'pid' : 'pids'} ${unproven.join(', ')} stopped but not proven ours, ${unproven.every((p) => resumed.includes(p)) ? 'resumed and not killed' : 'not killed'}`)
  if (survivors.length > 0) notes.push(`${survivors.length === 1 ? 'pid' : 'pids'} ${survivors.join(', ')} still running after SIGKILL`)
  if (scanFailed) notes.push('the process table could not be listed, so held processes may still run')
  if (lastFound.length > 0) notes.push(`${lastFound.length === 1 ? 'pid' : 'pids'} ${lastFound.join(', ')} still found after ${MAX_FREEZE_PASSES} passes, so more may be unseen`)
  return notes.length === 0 ? { ok: true } : { ok: false, note: notes.join('; ') }
}

/** Windows process rows (pid, ppid, creation ms): tg-hook first, then PowerShell; null when neither lists. */
export function windowsProcessRows(): number[][] | null {
  const budget = splitQueryBudget(HELPER_TIMEOUT_MS)
  const native = nativeProcessRows(budget.nativeMs)
  if (native !== null) return native.map((row) => [row.pid, row.ppid, row.createdMs])
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { " +
    "[string]$_.ProcessId + ' ' + $_.ParentProcessId + ' ' + " +
    "([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }"
  const listed = spawnSync(windowsPowerShellPath(), powerShellTextQueryArgs(script), {
    encoding: 'utf8', timeout: budget.remainingMs(), killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  })
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return null
  // Empty or garbled output is no listing: an empty table would read every pid as exited.
  const rows = listed.stdout.trim().split('\n').map((line) => line.trim().split(' ').map(Number))
  return rows.length > 0 && rows.every((row) => row.length === 3 && row.every(Number.isInteger)) ? rows : null
}

/** Re-reads a child: 'same' if still the listed child, 'exited', 'reused', 'unreadable' (listing failed). */

// 'reused' means another process now holds the pid: a different parent or creation time.
export function recheckChild(pid: number, root: number, created: number): 'same' | 'exited' | 'reused' | 'unreadable' {
  const rows = windowsProcessRows()
  if (rows === null) return 'unreadable'
  const row = rows.find(([p]) => p === pid)
  if (row === undefined) return 'exited'
  return row[1] === root && row[2] === created ? 'same' : 'reused'
}

/** Reads and kills for killChildrenOfExitedRoot; defaults: the real process table (re-read) and tree kill. */

// A test swaps them to drive the per-pid outcomes.
export interface ExitedRootDeps {
  readonly rows: () => number[][] | null
  readonly recheck: (pid: number, root: number, created: number) => ReturnType<typeof recheckChild>
  readonly kill: (pid: number) => KillResult
  /** The clock the shared deadline reads; defaults to performance.now. */
  readonly now?: () => number
  /** Shared by one exited shell's children; defaults to EXITED_ROOT_BUDGET_MS. */
  readonly budgetMs?: number
}

// limit: 20 s shared by the children of one exited shell; revisit-when: a real cleanup runs past 20 s.
const EXITED_ROOT_BUDGET_MS = 20_000

const DEFAULT_EXITED_ROOT_DEPS: ExitedRootDeps = { rows: windowsProcessRows, recheck: recheckChild, kill: killProcessTree }

/** Windows: ends exited-shell children by ppid and start. limit: grandchildren; revisit-when: job object. */
export function killChildrenOfExitedRoot(root: number, spawnedAt: number, exitedAt: number): KillResult {
  return killChildrenOfExitedRootOutcomes(root, spawnedAt, exitedAt).result
}

/** killChildrenOfExitedRoot, returning each child pid's decideOutcome verdict, read through deps. */

// Each verdict is kill_verdict.ts::decideOutcome's.
export function killChildrenOfExitedRootOutcomes(root: number, spawnedAt: number, exitedAt: number, deps: ExitedRootDeps = DEFAULT_EXITED_ROOT_DEPS): { readonly result: KillResult; readonly outcomes: ReadonlyMap<number, KillOutcome> } {
  const outcomes = new Map<number, KillOutcome>()
  const now = deps.now ?? (() => performance.now())
  const deadline = now() + (deps.budgetMs ?? EXITED_ROOT_BUDGET_MS)
  const rows = deps.rows()
  if (rows === null) return { result: { ok: false, note: 'the process list could not be read, so the shell\'s descendants were not ended' }, outcomes }
  const notes = new Set<string>()
  for (const [pid, ppid, created] of rows) {
    if (pid === undefined || !Number.isInteger(pid) || ppid !== root || created === undefined || !Number.isFinite(created)) continue
    if (created < spawnedAt || created > exitedAt) continue
    if (now() >= deadline) {
      outcomes.set(pid, decideOutcome({ signalled: false, deadlinePassed: true, latest: 'ours', aliveAfter: true }))
      notes.add('a child of the exited shell was not ended: the cleanup deadline passed')
      continue
    }
    // Every child is re-read before its signal: a pid may have exited and been reused since the table read.
    const recheck = deps.recheck(pid, root, created)
    if (recheck !== 'same') {
      const latest: Identity = recheck === 'unreadable' ? 'unknown' : recheck
      outcomes.set(pid, decideOutcome({ signalled: false, deadlinePassed: false, latest, aliveAfter: latest !== 'exited' }))
      if (recheck === 'unreadable') notes.add('the process list could not be re-read, so a child of the exited shell was not ended')
      continue
    }
    const killed = deps.kill(pid)
    outcomes.set(pid, decideOutcome({ signalled: true, deadlinePassed: false, latest: 'ours', aliveAfter: !killed.ok }))
    if (!killed.ok) notes.add(killed.note ?? 'a child of the exited shell could not be ended')
  }
  return { result: notes.size === 0 ? { ok: true } : { ok: false, note: [...notes].join('; ') }, outcomes }
}

/** A child started by {@link spawnOwned}: `kill` ends its whole tree now (at most once, and never after the child has exited), `release` drops the parent-side hooks once the child has finished. */
export interface OwnedChild {
  child: ChildProcess
  kill: () => KillResult
  /** After close, ends leftovers by owner token (Linux, macOS). revisit-when: a process group. */
  endLeftovers: () => void
  release: () => void
}

// One set of process hooks serves every live owned child, so any number of children at once adds four listeners, not four each (Node warns past ten).
const live = new Set<{ kill: () => void }>()
let hooked = false

function onProcessExit(): void {
  for (const owned of [...live]) owned.kill()
}

function onProcessSignal(signal: NodeJS.Signals): void {
  unhook()
  for (const owned of [...live]) owned.kill()
  if (process.platform === 'win32') process.exit(128 + ((os.constants.signals as Record<string, number>)[signal] ?? 0))
  // The hooks are off, so this second delivery takes the default action and the process dies of the signal.
  process.kill(process.pid, signal)
}

function hook(): void {
  if (hooked) return
  hooked = true
  process.on('exit', onProcessExit)
  for (const s of OWNER_SIGNALS) process.on(s, onProcessSignal)
}

function unhook(): void {
  if (!hooked) return
  hooked = false
  process.removeListener('exit', onProcessExit)
  for (const s of OWNER_SIGNALS) process.removeListener(s, onProcessSignal)
}

/** The owner chain a child carries: the chain this process was itself started under (a nested runner), then this spawn's token. */
function ownerChain(env: NodeJS.ProcessEnv, token: string): string {
  const outer = env[OWNER_TOKEN_VAR]
  return outer === undefined || outer === '' ? token : `${outer},${token}`
}

/** Spawn *file* as a child this process answers for. The tree is ended when the caller asks (`kill`, for a timeout or an overflow), when this process exits normally, and when it receives INT, TERM or HUP, in each case only while the child is still running. After a signal the process dies of that signal as it would have without the hook (POSIX), or exits 128 plus the signal number (Windows, where a signal cannot be re-raised). The hooks come off when the last live child closes or fails to start. Not covered: this process being killed outright (SIGKILL, TerminateProcess, a harness killing only its pid) runs nothing here. A tree kill that fails (the helper could not run, or a growing tree) is reported on stderr and the root is then ended through its handle, so a caller waiting on its exit is not left waiting. */
export function spawnOwned(file: string, args: string[], options: SpawnOptions): OwnedChild {
  // darwin has no /proc, so its owner token is found with ps -E (psTokenLookup).
  const token = process.platform === 'linux' || process.platform === 'darwin' ? randomUUID() : undefined
  const inherited = options.env ?? process.env
  const spawnOptions = token === undefined
    ? options
    : { ...options, env: { ...inherited, [OWNER_TOKEN_VAR]: ownerChain(inherited, token) } }
  const spawnedAt = Date.now()
  // Armed before spawn, so a signal that lands inside the spawn call still ends the tree; released below if spawn throws.
  hook()
  let child: ChildProcess
  try {
    child = spawn(file, args, spawnOptions)
  } catch (err) {
    if (live.size === 0) unhook()
    throw err
  }
  let killed = false
  let ended = false
  let closed = false
  let exitedAt = 0
  child.once('exit', () => {
    ended = true
    exitedAt = Date.now()
  })
  child.once('close', () => {
    ended = true
    closed = true
  })
  child.once('error', () => {
    if (child.pid === undefined) {
      ended = true
      closed = true
    }
  })
  // Shell gone, a descendant may hold its pipes: found by token (Linux, macOS) or dead shell pid (Windows).
  const endSurvivors = (pid: number): KillResult => {
    let result: KillResult = { ok: true }
    if (token !== undefined) result = killTokenCarriers(token)
    else if (process.platform === 'win32') result = killChildrenOfExitedRoot(pid, spawnedAt, exitedAt)
    if (!result.ok)
      process.stderr.write(
        `[token-goat: could not end descendants of exited pid ${pid}: ${result.note ?? 'unknown'}]\n`,
      )
    return result
  }
  let outcome: KillResult = { ok: true }
  const kill = (): KillResult => {
    if (killed || closed || child.pid === undefined) return outcome
    killed = true
    if (ended) {
      outcome = endSurvivors(child.pid)
      return outcome
    }
    const result = killProcessTree(child.pid)
    if (result.ok || ended) return outcome
    process.stderr.write(`[token-goat: could not end the process tree of pid ${child.pid}: ${result.note ?? 'unknown reason'}]\n`)
    // A tree kill that failed reached nothing (taskkill unreachable or wedged), so a caller waiting on the child's exit would wait for ever; the handle Node owns ends the root itself and cannot hit a reused pid, which a signal to the bare pid could.
    child.kill('SIGKILL')
    outcome = { ok: false, note: result.note ?? 'unknown reason' }
    return outcome
  }
  const endLeftovers = (): void => {
    if (child.pid !== undefined && closed) endSurvivors(child.pid)
  }
  const handle = { kill }
  const release = (): void => {
    live.delete(handle)
    if (live.size === 0) unhook()
  }
  live.add(handle)
  hook()
  child.once('close', release)
  // An error with a pid is a failed kill or send on a child that still runs, which stays hooked until it closes; only a failed spawn has nothing left to wait for.
  child.on('error', () => {
    if (child.pid === undefined) release()
  })
  return { child, kill, endLeftovers, release }
}
