/** HAND-DERIVED owned-process fixtures; all stores and process IDs are isolated per test. */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams, type SpawnSyncReturns } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect } from 'vitest'

import { COPILOT_CLI_HOOK_SCRIPT } from '../../src/bridges/copilot_cli.js'
import { nativeHookCommandLine } from '../../src/native_hook.js'
import { endpointFor, readServerKey } from '../../src/hook_ipc.js'
import { SESSION_START_OWNER_DEADLINE_EXIT, SESSION_START_TEST_BUDGET_ENV } from '../../src/bridges/shim_common.js'
import { startBudgetAtShimStart } from './shim_deadline.js'
import { slotStatus } from './hook_server_probe.js'
import { buildNative } from './native_bin.js'
import { startWatchdog, type Watchdog } from './stall_proof_watchdog.js'
import { killIfCommandLine } from './kill_if_command_line.js'
import { commandLineOf, queryProcessCommandLine } from '../../src/resident_process.js'
import { indexableDir } from './temp-config.js'
import { removeTree } from './remove_tree.js'

export const BUNDLE = join(process.cwd(), 'dist', 'token-goat.mjs')
/** The budget the tree fixtures give a start, through the test-only seam: the shorter budget production used before it became 10 s, so a case that waits for a hung helper to be cut off ends in seconds, not in the production budget. */
export const HUNG_START_BUDGET_MS = 3000
/** Quiet time with no child output, exit or awaited file before a watched row is declared hung. The product bounds every start by its own deadline (HUNG_START_BUDGET_MS plus cleanup), so this only catches a child that never answers at all; it is never asserted on and sits far above any loaded-machine delay of that deadline, which a 12 s limit did not (no progress for 12000 ms, last progress: child spawned). Moved 12000/15000/20000/40000/60000 -> 120000: a loaded Windows pre-push failed with "no progress for 12000 ms, last progress: child spawned" while the product's own deadline bounds every start. */
export const HANG_BACKSTOP_MS = 120_000
export const ownedRoots: string[] = []
export const ownedPids: number[] = []
// Command line each claimed pid had at its claim; cleanup walks a pid only while it still matches.
const ownedLines = new Map<number, string | null>()

/** Claims a pid for cleanup, recording its command line so a reused pid is not walked later. */
export function claimPid(pid: number, commandLine: string | null = commandLineOf(queryProcessCommandLine(pid))): void {
  if (!ownedPids.includes(pid)) ownedPids.push(pid)
  ownedLines.set(pid, commandLine)
}

/** True only while a claimed pid is alive with the command line recorded at its claim; fails closed. */
function consumeClaim(pid: number): boolean {
  const recorded = ownedLines.get(pid) ?? null
  ownedLines.delete(pid)
  if (recorded === null || recorded === '') return false
  return alive(pid) && commandLineOf(queryProcessCommandLine(pid)) === recorded
}
const watchdogs = new Map<string, { watchdog: Watchdog; quietLimitMs: number }>()

/** The one progress watchdog of a fixture's test: created by the first watched runner, shared by every later wait in that test, and stopped by cleanupTrees. */
export function fixtureWatchdog(fixture: { root: string }, quietLimitMs: number, label: string): Watchdog {
  const existing = watchdogs.get(fixture.root)
  if (existing) {
    if (existing.quietLimitMs !== quietLimitMs) throw new Error(`watchdog for ${fixture.root} already started with a quiet limit of ${String(existing.quietLimitMs)} ms, not ${String(quietLimitMs)} ms`)
    return existing.watchdog
  }
  const watchdog = startWatchdog({ quietLimitMs, label })
  watchdogs.set(fixture.root, { watchdog, quietLimitMs })
  return watchdog
}

function watchdogOf(fixture: { root: string }): Watchdog {
  const existing = watchdogs.get(fixture.root)
  if (!existing) throw new Error(`no watchdog started for ${fixture.root}; start one with a watched runner or fixtureWatchdog first`)
  return existing.watchdog
}

export function installStartupOwner(root: string): string {
  const relative = join('native', `win32-${process.arch}`, 'tg-hook.exe')
  const destination = join(root, relative)
  if (process.platform === 'win32') {
    mkdirSync(join(root, 'native', `win32-${process.arch}`), { recursive: true })
    // Mandatory built artifact, never a skipped test or an automatic worker build.
    copyFileSync(buildNative(), destination)
  }
  return destination
}

export function buildWindowsBoundary(root: string): string {
  const destination = join(root, 'git boundary 日本.exe')
  const compiled = spawnSync('rustc', [
    '--edition=2024', '--remap-path-prefix', `${process.cwd()}=/fixture`,
    join(process.cwd(), 'tests', 'helpers', 'session_start_boundary.rs'), '-o', destination,
  ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  expect(compiled.status, compiled.error?.message ?? compiled.stderr).toBe(0)
  return destination
}

/** The parent of the fixtures that need a project the dirty queue accepts, which the OS temp dir is not. It is inside the run root under the repo's .tmp/, so a worker these fixtures start is ended by the globalSetup teardown, or by the next run's sweep when the run was killed (tests/setup/build-bundle.ts::killDaemonsUnder). */
export function startupWorkerFixtureParent(): string {
  return indexableDir()
}

export function treeFixture(parent: string = tmpdir()): { root: string; project: string; env: NodeJS.ProcessEnv; shim: string } {
  const root = mkdtempSync(join(parent, 'tg-session-tree-'))
  ownedRoots.push(root)
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  const scratch = Object.fromEntries(['user', 'tmp', 'appdata', 'claude', 'copilot', 'codex', 'xdgconfig'].map((name) => [name, join(root, 'iso', name)]))
  for (const dir of Object.values(scratch)) mkdirSync(dir, { recursive: true })
  const shim = join(root, 'shim.cjs')
  // A slow node boot must not spend the shim's budget before the shim runs; see shim_deadline.ts.
  writeFileSync(shim, startBudgetAtShimStart(COPILOT_CLI_HOOK_SCRIPT))
  installStartupOwner(root)
  return {
    root, project, shim,
    // TOKEN_GOAT_DATA_DIR names a folder that differs from the one LOCALAPPDATA or XDG_DATA_HOME gives: a folder equal to a default counts as default, where a worktree build starts no resident.
    env: { ...process.env, TOKEN_GOAT_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home, TOKEN_GOAT_DATA_DIR: join(home, 'tg-data'),
      HOME: scratch['user'], USERPROFILE: scratch['user'], APPDATA: scratch['appdata'], XDG_CONFIG_HOME: scratch['xdgconfig'],
      CLAUDE_CONFIG_DIR: scratch['claude'], COPILOT_HOME: scratch['copilot'], CODEX_HOME: scratch['codex'], TEMP: scratch['tmp'], TMP: scratch['tmp'],
      TOKEN_GOAT_HOOK_SERVER: '0', TOKEN_GOAT_NATIVE_HOOKS: '0', TOKEN_GOAT_EMBED: '0', [SESSION_START_TEST_BUDGET_ENV]: String(HUNG_START_BUDGET_MS) },
  }
}

/** The pids of `pids` still alive once they have all gone or `watchdog` declares the wait stalled. The run's SIGKILL is a request: it returns before the victim has run its exit (a probe right after it saw an alive, non-zombie process 53 of 400 times on Linux), so a pid seen alive is waited on, never counted a survivor at first sight. The wait ends on a condition, the pids going away, and is bounded by the progress watchdog alone; `alive` never reads false for a live process, so a real survivor is still reported. */
export async function survivorsAfterWait(pids: readonly number[], watchdog: Watchdog, seam: { alive?: (pid: number) => boolean; pause?: () => Promise<void> } = {}): Promise<number[]> {
  const probe = seam.alive ?? alive
  const stalled = watchdog.failed.then(() => false, () => true)
  while (pids.some(probe)) {
    const paused = seam.pause ? seam.pause() : new Promise<void>((resolve) => setTimeout(resolve, 20))
    if (await Promise.race([paused.then(() => false), stalled])) break
  }
  return pids.filter(probe)
}

/** Every pid file this fixture wrote names a process that is gone; the invariant holds whether or not the run reached its interesting step. A pid still exiting when the run ended is waited for under the fixture's watchdog; one that never goes fails here. */
export async function assertTreeDead(fixture: ReturnType<typeof treeFixture>): Promise<void> {
  const named = new Map<number, string>()
  for (const name of readdirSync(fixture.root).filter((entry) => entry.endsWith('.pid'))) {
    const pid = Number(readFileSync(join(fixture.root, name), 'utf8'))
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (!ownedPids.includes(pid)) claimPid(pid)
    named.set(pid, name)
  }
  const watchdog = watchdogs.get(fixture.root)?.watchdog ?? fixtureWatchdog(fixture, HANG_BACKSTOP_MS, 'tree teardown')
  const survivors = await survivorsAfterWait([...named.keys()], watchdog)
  expect(survivors.map((pid) => `${named.get(pid) ?? ''} names pid ${String(pid)}`), 'pids that survived the run').toEqual([])
}

/** Resolves when `path` exists, by directory watch rather than a clock; the caller races it against the process closing. */
export function fileAppears(path: string, watchdog?: Watchdog): { appeared: Promise<void>; stop: () => void } {
  let watcher: ReturnType<typeof watch> | undefined
  const appeared = new Promise<void>((resolve) => {
    const found = (): void => { watchdog?.progress(`file appeared: ${path}`); resolve() }
    watcher = watch(dirname(path), () => { if (existsSync(path)) found() })
    if (existsSync(path)) found()
  })
  return { appeared, stop: () => watcher?.close() }
}

const OWED_REMINDER_PHRASE = 'must outlive a compaction'

function collectStrings(value: unknown, into: string[]): string[] {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) collectStrings(item, into)
  return into
}

/** The text a hook's JSON stdout carries, with JSON escaping removed; `{}` and non-JSON yield an empty string. */
export function contextText(stdout: string): string {
  try { return collectStrings(JSON.parse(stdout), []).join('\n') } catch { return '' }
}

export function reminderCount(stdout: string): number {
  return contextText(stdout).split(OWED_REMINDER_PHRASE).length - 1
}

/** The first post_tool_use of a session on a host whose start may be deferred: the shipping bundle, isolated, no worker. */
export function runOwedToolCall(fixture: ReturnType<typeof treeFixture>, harness: 'copilot_cli' | 'vscode', sessionId: string): Promise<string> {
  const watchdog = watchdogOf(fixture)
  const exited = new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, 'hook', 'post_tool_use'], {
      cwd: fixture.project, windowsHide: true, stdio: 'pipe',
      env: { ...fixture.env, TOKEN_GOAT_HARNESS_OVERRIDE: harness, TOKEN_GOAT_NO_WORKER_SPAWN: '1', TOKEN_GOAT_HOOK_SERVER: '0' },
    })
    if (child.pid !== undefined) claimPid(child.pid)
    let stdout = ''
    let stderr = ''
    watchdog.progress('post_tool_use spawned')
    child.stdout.on('data', (chunk: Buffer) => { watchdog.progress('post_tool_use stdout'); stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { watchdog.progress('post_tool_use stderr'); stderr += chunk.toString() })
    child.stdin.on('error', () => undefined)
    child.once('error', reject)
    child.once('close', (code) => { watchdog.progress('post_tool_use closed'); if (code === 0) resolve(stdout); else reject(new Error(`post_tool_use exited ${String(code)}: ${stderr}`)) })
    child.stdin.end(JSON.stringify({ session_id: sessionId, cwd: fixture.project, hook_event_name: 'PostToolUse', tool_name: 'TgDeferredProbe', tool_input: {}, tool_response: { output: 'raw' } }))
  })
  return Promise.race([exited, watchdog.failed])
}

/** Whether the shim read this session's payload and stamped the start as begun; HAND-DERIVED from the sidecar name (session id with non-word characters replaced, cut to 64) the shim and src/session_store.ts both write. A start cut off before its payload was read has no id to stamp, so by the begun-start contract it owes nothing. */
export function startBegan(fixture: ReturnType<typeof treeFixture>, sessionId: string): boolean {
  const home = fixture.env['TOKEN_GOAT_HOME'] as string
  return existsSync(join(home, 'sessions', `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}.session-start`))
}

/** The owed path for a start that failed open: when the shim had read the payload, two concurrent first tool calls carry the reminder exactly once between them and the stdout that carried it is returned; when it had not, nothing is owed, no call may carry the reminder, and null is returned. */
export async function assertOwedDeliveredOnce(fixture: ReturnType<typeof treeFixture>, harness: 'copilot_cli' | 'vscode', sessionId: string): Promise<string | null> {
  const began = startBegan(fixture, sessionId)
  const calls = await Promise.all([runOwedToolCall(fixture, harness, sessionId), runOwedToolCall(fixture, harness, sessionId)])
  expect(calls.reduce((sum, call) => sum + reminderCount(call), 0), `tool calls after a missed start (begun=${String(began)}): ${calls.join(' --- ')}`).toBe(began ? 1 : 0)
  return began ? calls.find((call) => reminderCount(call) === 1) as string : null
}

/** What a start that machine load pushed past its own deadline prints on stderr instead of the refusal a row provokes. */
export const DEADLINE_FAIL_OPEN = /overall deadline exceeded|input deadline exceeded|insufficient time for process-tree cleanup|timed out/

// The drift notices reconcileNote prints when git's listing missed its deadline (src/hooks_session_start.ts::reconcileNote): the worker finishes that check, so either notice is a delivered start. A budget-exhausted sweep may put its own clause before the git clause.
export const DEFERRED_DRIFT_NOTICE = /token-goat: index drift check (?:is running in the background worker|(?:\(sweep stopped[^\n]*?\) )?\(git did not answer in time listing the project files, so new files could not be found; the background worker is finishing the check\))/

// reconcileNote's unqueued return (src/hooks_session_start.ts::reconcileNote): drift found, and the queue could not take the paths, so no reindex was queued.
export const UNQUEUED_DRIFT_NOTICE = /token-goat: found [^\n]*, but (?:\d+ of them|it|they) could not be queued for reindexing, so symbol lookups may stay stale until token-goat index runs here\./

// reconcileNote's total-zero notice for a sweep that ran out of budget with no git timeout (src/hooks_session_start.ts::reconcileNote): nothing found, nothing queued, no worker asked.
export const PARTIAL_SWEEP_NOTICE = /token-goat: index drift check \(sweep stopped at its time budget with (?:(?!git did not answer)[^\n])*\) found nothing in the part it had time to scan/

// A start's drift line is exactly one of reconcileNote's outputs: the prompt reindex, the deferred check the worker finishes, or the budget-partial sweep that queued nothing. Every other text fails the named assertion, including "could not be queued" (the fixture is outside the OS temp dir) and a git timeout that did not reach the worker.
export function expectDriftNotice(stdout: string): 'reindexing' | 'deferred' | 'unqueued' | 'partial' | 'silent' {
  if (stdout.includes('token-goat: reindexing ')) return 'reindexing'
  if (DEFERRED_DRIFT_NOTICE.test(stdout)) return 'deferred'
  // reconcileNote returns null, and the start prints no drift line, when its complete sweep found the index already matching disk: a running worker that got to the edit before the sweep does that.
  if (!/token-goat: (?:index drift check|found )/.test(stdout)) return 'silent'
  // reconcileNote's unqueued branch: drift was found, but the queue refused the paths (a fixture under the OS temp dir), so the start names the drift and says it was not reindexed.
  if (UNQUEUED_DRIFT_NOTICE.test(stdout)) return 'unqueued'
  expect(stdout, 'the start must name a reindex, the deferred background drift check, or the partial sweep that queued nothing').toMatch(PARTIAL_SWEEP_NOTICE)
  return 'partial'
}

/** Whether a direct run of the native startup owner ended on its own deadline with nothing acknowledged: exit 1 naming the cleanup reserve or the work deadline, or the deadline thread's exit code with no text (native/tg-hook/src/startup_owner.rs::execute, FORMAT-DERIVED), which stops the owner wherever it is, even with the acknowledgement half written. */
export function ownerEndedOnDeadline(result: { status: number | null; stderr: string }): boolean {
  if (result.status === SESSION_START_OWNER_DEADLINE_EXIT) return true
  return result.status === 1 && /insufficient time for process-tree cleanup|hook helper timed out/.test(result.stderr)
}

/** The two outcomes of a row whose premise (the helper reached its interesting step) load can pre-empt, both asserted and the branch recorded with ctx.annotate. Returns true when the premise files exist (strong branch: the caller runs its full assertions). Otherwise the weak branch is asserted here and false is returned: exactly `{}` on stdout, a deadline fail-open on stderr, every owned pid dead, and the owed path delivering once if the start began. */
export async function premiseBranch(
  context: { annotate: (message: string) => Promise<unknown> }, fixture: ReturnType<typeof treeFixture>,
  result: { stdout: string; stderr: string }, premise: string[], sessionId: string,
): Promise<boolean> {
  if (premise.every((path) => existsSync(path))) {
    await context.annotate('branch: strong (premise reached)')
    return true
  }
  await context.annotate('branch: weak (deadline fired before the premise)')
  expect(result.stdout, `premise ${premise.join(', ')} was not reached and the start did not fail open`).toBe('{}')
  expect(result.stderr, 'premise not reached without a deadline fail-open').toMatch(DEADLINE_FAIL_OPEN)
  await assertTreeDead(fixture)
  await assertOwedDeliveredOnce(fixture, 'copilot_cli', sessionId)
  return false
}

/** The state letter from one read of /proc/<pid>/stat, 'X' (dead) when the read finds no such file, or null when it fails otherwise. A zombie reaped between the kill(pid, 0) probe and this read leaves no stat file, and that is a process that exited, not one whose state is unreadable. */
export function linuxProcessState(readStat: () => string): string | null {
  try {
    const stat = readStat()
    // The command name sits in parentheses and may itself hold spaces or parentheses, so the state is the first field after the last close.
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) || null
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'X' : null }
}

/** The state letter from one `ps -o stat= -p <pid>` run, 'X' (dead) when ps ran and found no such process (exit 1 with nothing printed), or null when ps could not run or failed otherwise. A process that exits between the kill(pid, 0) probe and this listing is gone, not unreadable. */
export function darwinProcessState(listing: { status: number | null; stdout: string; error?: Error }): string | null {
  if (listing.error) return null
  if (listing.status === 0) return listing.stdout.trim().slice(0, 1) || null
  return listing.status === 1 && listing.stdout.trim() === '' ? 'X' : null
}

/** The state letter the OS reports for `pid` (R, S, D, Z, X, ...), or null where the platform has no such state or it cannot be read. Linux reads /proc; macOS asks `ps`. */
function processState(pid: number): string | null {
  if (process.platform === 'linux') return linuxProcessState(() => readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  if (process.platform === 'darwin') return darwinProcessState(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true }))
  return null
}

/** Whether `pid` names a process that has not exited. A killed process whose parent has not waited for it yet is a zombie: kill(pid, 0) answers yes for it, though it runs nothing and holds nothing, and a parent blocked in a synchronous wait (the cleanup loop) or on its way out (the shim handing its child to init) leaves it that way for a while. An unreadable state counts as alive. */
export function alive(pid: number): boolean {
  try { process.kill(pid, 0) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
  const state = processState(pid)
  return state !== 'Z' && state !== 'X'
}

/** The process table aliveAs and killAndVerify consult; each member defaults to the real probe, and a test supplies fakes. */
export interface LivenessSeam { alive?: (pid: number) => boolean; readLine?: (pid: number) => string | null }

/** The live command line for aliveAs, folded from the query: gone and failed both read as null, which aliveAs resolves by probing the pid itself. */
const defaultLiveLine = (pid: number): string | null => commandLineOf(queryProcessCommandLine(pid))

/** Whether `pid` is still the process whose command line was `commandLine` when it was recorded. A bare pid is a claim: the OS hands a freed number to the next process it starts (36 of 300 sequential spawns on Windows), so `alive` on a pid whose owner has been ended can report a stranger. An identity that cannot be read fails closed, because a missed orphan is silent and a false survivor is loud: a null or empty recorded line means the query failed or the process was absent from the listing (it does not mean gone), and a null live read means the query failed now (it does not mean gone); a live pid in either case counts as ours. Pass a recorded line only for a pid seen alive when it was recorded; a pid that was not alive then is not a survivor, and the caller leaves it out. */
export function aliveAs(pid: number, commandLine: string | null, seam: LivenessSeam = {}): boolean {
  if (!(seam.alive ?? alive)(pid)) return false
  const recorded = commandLine?.trim() ?? ''
  if (recorded === '') return true
  const current = (seam.readLine ?? defaultLiveLine)(pid)
  // A gone or failed read counts as ours only while the pid still answers: a process that exited between the probe above and the read has no line because it is gone, and a failed query says nothing about whether it exited.
  if (current === null) return (seam.alive ?? alive)(pid)
  return current.trim() === recorded
}

export function readOwnedPid(path: string): number {
  const text = readFileSync(path, 'utf8')
  const pid = Number(text)
  expect(Number.isInteger(pid) && pid > 0, `pid file ${path} held ${JSON.stringify(text)}`).toBe(true)
  claimPid(pid)
  return pid
}

function removeWhenReleased(root: string): void {
  const deadline = Date.now() + HANG_BACKSTOP_MS
  for (;;) {
    try { return removeTree(root) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
}

/** Ends every tree the fixtures started and deletes their roots; the sweep lists the process table on every row. */
export function cleanupTrees(): void {
  endTrees('always')
}

/** `cleanupTrees` for a describe whose rows start only through spawnSync: the process-table sweep runs only for a row that recorded a pid. */
export function cleanupTreesWhenRecorded(): void {
  endTrees('when-recorded')
}

function endTrees(sweep: 'always' | 'when-recorded'): void {
  // Every phase runs whatever an earlier one threw (a pid whose line cannot be read, a failed listing, a locked directory), so a failure to end one tree never leaves the others running; the failures are then raised together.
  const failures: unknown[] = []
  let startedAny = false
  const attempt = (phase: () => void): void => {
    try { phase() } catch (error) { failures.push(error) }
  }
  attempt(() => {
    for (const { watchdog } of watchdogs.values()) watchdog.stop()
    watchdogs.clear()
  })
  attempt(() => {
    // Also recover PIDs if an observation rejected before the assertion registered them. Only this fixture's own root-level PID files are considered.
    for (const root of ownedRoots) {
      for (const name of readdirSync(root).filter((name) => name.endsWith('.pid'))) {
        const pid = Number(readFileSync(join(root, name), 'utf8'))
        if (Number.isInteger(pid) && pid > 0 && !ownedPids.includes(pid)) claimPid(pid)
      }
    }
  })
  attempt(() => {
    const victims = new Map<number, string>()
    const claimed = ownedPids.splice(0).reverse()
    startedAny = claimed.length > 0
    const recorded = claimed.filter(consumeClaim)
    // The tree walk needs the table only while a recorded pid is still alive: a row that started nothing, or whose helpers have all exited, has no tree to walk.
    const table = recorded.length === 0 ? new Map<number, { ppid: number; args: string }>() : listProcesses()
    const walk = (pid: number): void => {
      if (victims.has(pid)) return
      victims.set(pid, table.get(pid)?.args ?? '')
      for (const [child, entry] of table) if (entry.ppid === pid) walk(child)
    }
    for (const pid of recorded) walk(pid)
    killAndVerify(victims)
  })
  // Sweeps strays no recorded pid reaches. A 'when-recorded' row with no pid skips it: a listing costs ~1 s here.
  attempt(() => {
    if (sweep === 'when-recorded' && !startedAny && ownedRoots.length === 0) return
    const roots = ownedRoots.map((root) => root.toLowerCase().replaceAll('/', '\\'))
    const strays = new Map<number, string>()
    for (const [pid, entry] of listProcesses()) {
      if (pid !== process.pid && roots.some((root) => entry.args.toLowerCase().replaceAll('/', '\\').includes(root))) strays.set(pid, entry.args)
    }
    killAndVerify(strays)
  })
  // The delete retry covers handle rundown only (12-25 ms measured on a quiet machine); the long EPERM locks came from a time-boxed taskkill that left the worker alive and from an owner orphaned outside the kill list.
  for (const root of ownedRoots.splice(0)) attempt(() => { removeWhenReleased(root) })
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, `${String(failures.length)} cleanup phases failed`)
}

/** One launch of the process lister; the seam listProcesses launches through. */
export type ProcessListingLaunch = () => Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error' | 'stdout' | 'stderr'>

function launchProcessListing(): ReturnType<ProcessListingLaunch> {
  return process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.ParentProcessId + [char]9 + $_.CommandLine }'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
    : spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/** A lister that exits non-zero having printed nothing on either stream never ran its query: Windows fails the start of a process that way (a DLL initialisation failure) when many processes start at once. The listing is this fixture's tool for finding what to kill, not something a test asserts, so a start that produced no output at all is launched again, three launches in all. A lister that ran and failed, or could not be spawned, is reported at once with its status, signal and stderr. */
const LISTING_LAUNCHES = 3

export function listProcesses(launch: ProcessListingLaunch = launchProcessListing): Map<number, { ppid: number; args: string }> {
  const win = process.platform === 'win32'
  let listing = launch()
  for (let launched = 1; launched < LISTING_LAUNCHES && listing.error === undefined && listing.status !== 0 && (listing.stdout ?? '') === '' && (listing.stderr ?? '').trim() === ''; launched++) listing = launch()
  if (listing.error !== undefined || listing.status !== 0) throw new Error(`process listing failed: status ${String(listing.status)}, signal ${String(listing.signal)}, ${listing.error?.message ?? (listing.stderr ?? '')}`)
  const table = new Map<number, { ppid: number; args: string }>()
  for (const line of listing.stdout.split(/\r?\n/)) {
    const match = win ? /^(\d+)\t(\d+)\t(.*)$/.exec(line) : /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), args: match[3] })
  }
  return table
}

/** The seams killAndVerify reads through, each defaulting to the real probe: the table, the checked kill, and the quiet time a victim gets before it is reported. */
export interface KillSeam extends LivenessSeam { killIfCommandLine?: typeof killIfCommandLine; backstopMs?: number }

// SIGKILL/TerminateProcess through killIfCommandLine, never a time-boxed taskkill and never a bare number: a pid is signalled only while its current command line equals the one recorded in the listing. A victim recorded with an empty line (a CIM null CommandLine, or a root missing from the listing) has no identity to check, so it is never signalled blind and, while its pid is alive, it is reported as a survivor. A running victim whose line cannot be read is not signalled either: the next round asks again, and a victim still alive at the backstop is reported with its command line.
export function killAndVerify(victims: Map<number, string>, seam: KillSeam = {}): void {
  const still = (pid: number): boolean => aliveAs(pid, victims.get(pid) ?? null, seam)
  const checkedKill = seam.killIfCommandLine ?? killIfCommandLine
  // A pid the checked kill cannot decide (it throws for a live pid whose line cannot be read) neither stops the round nor ends the wait: the rest are still signalled, the pid is asked again next round, and the first such failure of a pid that is still alive at the end rides on the survivor error as its cause, and a pid a later call decided or that is gone leaves none.
  const undecided = new Map<number, unknown>()
  const killRound = (pids: Iterable<number>): void => {
    for (const pid of pids) {
      const recorded = (victims.get(pid) ?? '').trim()
      if (recorded === '') continue
      try {
        checkedKill(pid, (line) => line.trim() === recorded)
        undecided.delete(pid)
      } catch (error) {
        if (!undecided.has(pid)) undecided.set(pid, error)
      }
    }
  }
  // A kill that was refused or missed in one round (Windows refuses TerminateProcess on a process that is exiting) is re-issued next round until the pid is gone.
  killRound(victims.keys())
  // Moved 5000 -> 120000: EPERM on an already-exiting process answers for a moment before the process is gone.
  const gone = Date.now() + (seam.backstopMs ?? HANG_BACKSTOP_MS)
  for (;;) {
    const remaining = [...victims.keys()].filter(still)
    if (remaining.length === 0 || Date.now() >= gone) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    killRound(remaining)
  }
  const survivorPids = [...victims.keys()].filter(still)
  if (survivorPids.length === 0) return
  const survivors = survivorPids.map((pid) => `${pid} ${victims.get(pid) ?? ''}`)
  const undecidedPid = survivorPids.find((pid) => undecided.has(pid))
  throw new Error(`fixture process still alive ${String((seam.backstopMs ?? HANG_BACKSTOP_MS) / 1000)} s after SIGKILL: ${survivors.join('; ')}`, { cause: undecidedPid === undefined ? undefined : undecided.get(undecidedPid) })
}

export function indexTreeFixture(fixture: ReturnType<typeof treeFixture>): void {
  writeFileSync(join(fixture.project, 'example.ts'), 'export function ownedExample() { return 1 }\n')
  for (const args of [['init', '-q'], ['add', 'example.ts']]) {
    const result = spawnSync('git', args, { cwd: fixture.project, encoding: 'utf8', windowsHide: true })
    expect(result.status, result.stderr).toBe(0)
  }
  // Prints nothing until it exits, so no limit is set here: the test's own timeout is the hang backstop.
  const index = spawnSync(process.execPath, [BUNDLE, 'index', '.'], {
    cwd: fixture.project, env: fixture.env, encoding: 'utf8', windowsHide: true,
  })
  expect(index.status, index.stderr).toBe(0)
}

export function runTreeShim(options: {
  fixture: ReturnType<typeof treeFixture>; entry: string; quietLimitMs: number; delayMs?: number; payload?: Record<string, unknown>; endInput?: boolean; deadline?: number; nodeArgs?: string[]
}): { child: ChildProcessWithoutNullStreams; done: Promise<{ stdout: string; stderr: string; elapsed: number }> } {
  const { fixture, entry } = options
  const watchdog = fixtureWatchdog(fixture, options.quietLimitMs, 'tree shim')
  const started = performance.now()
  const deadlineArgs = options.deadline === undefined ? [] : [`--session-start-deadline=${String(options.deadline)}`]
  const child = spawn(process.execPath, [...(options.nodeArgs ?? []), fixture.shim, 'sessionStart', entry, ...deadlineArgs], {
    cwd: fixture.project, env: fixture.env, stdio: 'pipe', windowsHide: true,
  })
  if (child.pid !== undefined) claimPid(child.pid)
  child.stdin.on('error', () => undefined)
  let stdout = ''
  let stderr = ''
  let inputTimer: ReturnType<typeof setTimeout> | undefined
  child.stdout.on('data', (chunk: Buffer) => { watchdog.progress('child stdout'); stdout += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { watchdog.progress('child stderr'); stderr += chunk.toString() })
  child.once('spawn', () => watchdog.progress('child spawned'))
  const closed = new Promise<{ stdout: string; stderr: string; elapsed: number }>((resolve, reject) => {
    child.once('error', (error) => { clearTimeout(inputTimer); reject(error) })
    child.once('close', (code) => {
      watchdog.progress('child closed')
      clearTimeout(inputTimer)
      if (code !== 0) reject(new Error(`shim exited ${String(code)}: ${stderr}`))
      else resolve({ stdout, stderr, elapsed: performance.now() - started })
    })
  })
  const done = Promise.race([closed, watchdog.failed])
  const send = (): void => {
    watchdog.progress('input sent')
    const input = JSON.stringify(options.payload ?? { sessionId: 'owned-tree', workingDirectory: fixture.project })
    if (options.endInput === false) child.stdin.write(input)
    else child.stdin.end(input)
  }
  if (options.delayMs) inputTimer = setTimeout(send, options.delayMs)
  else send()
  return { child, done }
}

/** Use the shipping installer's native command and shell quoting. */
export function runInstalledStartup(options: {
  fixture: ReturnType<typeof treeFixture>; entry: string; payload?: Record<string, unknown>
  shell?: 'cmd' | 'powershell'; alias?: boolean; input?: string; delayMs?: number
  endInput?: boolean; event?: 'sessionStart' | 'preToolUse'; quietLimitMs: number
}): ReturnType<typeof runTreeShim> {
  const { fixture, entry } = options
  const previousEntry = process.argv[1]
  const previousNative = process.env['TOKEN_GOAT_NATIVE_HOOKS']
  let command: string
  try {
    process.argv[1] = entry
    process.env['TOKEN_GOAT_NATIVE_HOOKS'] = '1'
    // The installer's own command builders around the built client, not its decision to wire the client in: that decision runs `tg-hook --selftest` on a 5 s budget a starved machine misses (install then writes the Node form and says so), and native_hook_install_e2e and native_hook_fallback own it.
    const built = nativeHookCommandLine(options.shell === 'powershell' ? 'powershell' : 'cmd', buildNative(), 'copilot_cli', fixture.shim, options.event ?? 'sessionStart')
    if (built === undefined) throw new Error('native command unavailable')
    command = built
    expect(command).toContain('tg-hook.exe')
    if (options.alias) {
      const alias = nativeHookCommandLine('cmd', installStartupOwner(fixture.root), 'copilot_cli', fixture.shim, 'SessionStart', entry)
      if (alias === undefined) throw new Error('native alias command unavailable')
      command = alias
    }
  } finally {
    process.argv[1] = previousEntry
    if (previousNative === undefined) delete process.env['TOKEN_GOAT_NATIVE_HOOKS']
    else process.env['TOKEN_GOAT_NATIVE_HOOKS'] = previousNative
  }
  const watchdog = fixtureWatchdog(fixture, options.quietLimitMs, 'installed startup')
  const started = performance.now()
  const child = options.shell === 'powershell'
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      cwd: fixture.project, env: fixture.env, stdio: 'pipe', windowsHide: true,
    })
    : spawn(command, {
      shell: true, cwd: fixture.project, env: fixture.env, stdio: 'pipe', windowsHide: true,
    })
  if (child.pid !== undefined) claimPid(child.pid)
  child.stdin.on('error', () => undefined)
  let stdout = ''
  let stderr = ''
  let inputTimer: ReturnType<typeof setTimeout> | undefined
  child.stdout.on('data', (chunk: Buffer) => { watchdog.progress('child stdout'); stdout += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { watchdog.progress('child stderr'); stderr += chunk.toString() })
  child.once('spawn', () => watchdog.progress('child spawned'))
  const closed = new Promise<{ stdout: string; stderr: string; elapsed: number }>((resolve, reject) => {
    child.once('error', error => { clearTimeout(inputTimer); reject(error) })
    child.once('close', code => {
      watchdog.progress('child closed')
      clearTimeout(inputTimer)
      child.stdin.destroy()
      if (code !== 0) reject(new Error(`installed startup exited ${String(code)}: ${stderr}`))
      else resolve({ stdout, stderr, elapsed: performance.now() - started })
    })
  })
  const done = Promise.race([closed, watchdog.failed])
  const send = (): void => {
    watchdog.progress('input sent')
    const input = options.input ?? JSON.stringify(options.payload ?? {
      sessionId: 'installed-startup', workingDirectory: fixture.project,
    })
    if (options.endInput) child.stdin.end(input)
    else child.stdin.write(input)
  }
  if (options.delayMs) inputTimer = setTimeout(send, options.delayMs)
  else send()
  return { child, done }
}

export async function assertInstalledResidentBypass(fixture: ReturnType<typeof treeFixture>, quietLimitMs: number): Promise<void> {
  const watchdog = fixtureWatchdog(fixture, quietLimitMs, 'resident bypass')
  fixture.env['TOKEN_GOAT_HOOK_SERVER'] = '1'
  const server = spawn(process.execPath, [BUNDLE, 'hook-server', 'run', '--slot', '0'], {
    cwd: fixture.project, env: fixture.env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  if (server.pid !== undefined) claimPid(server.pid)
  let diagnostics = ''
  server.stderr?.on('data', (chunk: Buffer) => { watchdog.progress('resident stderr'); diagnostics += chunk.toString() })
  // e9bdb382d: the fixture names its data folder in TOKEN_GOAT_DATA_DIR, so the resident writes its key and answers there, not under the default folder.
  const data = fixture.env['TOKEN_GOAT_DATA_DIR'] ?? join(fixture.root, 'home', 'dfk-helper', 'token-goat')
  const endpoint = endpointFor(0, data, dirname(BUNDLE))
  let key: Buffer | undefined
  for (;;) {
    key = readServerKey(data)
    if (key && await slotStatus(endpoint, key)) break
    if (server.exitCode !== null) throw new Error(`resident did not start: ${diagnostics}`)
    await Promise.race([new Promise(resolve => setTimeout(resolve, 20)), watchdog.failed])
  }
  watchdog.progress('resident answered')
  const residentKey: Buffer = key
  // A resident that is busy answers a status request when it comes free, not within a fixed time: ask again, under the watchdog, until it answers.
  const answeredStatus = async (): Promise<NonNullable<Awaited<ReturnType<typeof slotStatus>>>> => {
    for (;;) {
      const status = await slotStatus(endpoint, residentKey)
      if (status) return status
      await Promise.race([new Promise(resolve => setTimeout(resolve, 20)), watchdog.failed])
    }
  }
  const initial = await answeredStatus()
  const ordinary = await runInstalledStartup({
    fixture, entry: BUNDLE, event: 'preToolUse', endInput: true, quietLimitMs,
    payload: { sessionId: 'ordinary-positive-control', workingDirectory: fixture.project, toolName: 'view', toolArgs: { path: 'example.ts' } },
  }).done
  expect(ordinary.stderr).toBe('')
  const before = await answeredStatus()
  expect(before.served).toBe(initial.served + 1)
  // The start runs a helper that never answers until released (it sits beside the bundle, where the shim looks for the native owner), so the seam budget ends the start on every machine: the outcome is the same fail-open, the resident serves nothing, and the context owed is delivered by the first tool call. The release file is written when the clients have exited, so no process outlives the case.
  const stubs: string[] = []
  try {
    for (const endInput of [false, true]) {
      // One stub per start, each with its own release file, so the stub that sees its file can delete it without stranding a second stub waiting on the same one. Provenance: HAND-DERIVED, a script written for this case: it records its pid, polls for its release file, deletes it and exits.
      const stub = join(dirname(BUNDLE), `resident-bypass-stub-${String(process.pid)}-${String(endInput)}.cjs`)
      stubs.push(stub)
      writeFileSync(stub, `const fs = require('node:fs')\nconst f = __filename + '.release'\nfs.writeFileSync(__filename + '.pid', String(process.pid))\nsetInterval(() => { if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); process.exit(0) } }, 50)\n`)
      const startup = await runInstalledStartup({ fixture, entry: stub, endInput, quietLimitMs }).done
      expect(startup.stdout).toBe('{}')
      expect(startup.stderr).toContain('SessionStart failed open: ')
      expect((await answeredStatus()).served, 'startup was served by the resident').toBe(before.served)
      await assertOwedDeliveredOnce(fixture, 'copilot_cli', 'installed-startup')
    }
  } finally {
    for (const stub of stubs) {
      // The owner usually kills the stub with the rest of the helper tree; one still alive is released and waited for, and either way the files it leaves beside the bundle are removed.
      let pid: number | undefined
      try { pid = Number(readFileSync(`${stub}.pid`, 'utf8')) } catch { /* the stub never ran */ }
      if (pid !== undefined && Number.isInteger(pid) && pid > 0 && alive(pid)) {
        writeFileSync(`${stub}.release`, 'released')
        while (alive(pid)) await Promise.race([new Promise(resolve => setTimeout(resolve, 20)), watchdog.failed])
      }
      rmSync(`${stub}.release`, { force: true })
      rmSync(`${stub}.pid`, { force: true })
      unlinkSync(stub)
    }
  }
  // Prints nothing until it exits and waits for a busy slot on its own, so no limit is set here: the test's own timeout is the hang backstop.
  const stopped = spawnSync(process.execPath, [BUNDLE, 'hook-server', 'stop'], {
    cwd: fixture.project, env: fixture.env, encoding: 'utf8', windowsHide: true,
  })
  expect(stopped.status, stopped.stderr).toBe(0)
}
