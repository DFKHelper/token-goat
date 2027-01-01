/** What the prepush_cap_smoke*.test.ts files share: the bash runner, and the real hook run with stub legs, its per-row teardown and the leftover check. */
import path from 'node:path'
import { type ChildProcess, type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { STOP_CLEANUP_S } from '../../scripts/prepush-budget.mjs'
import { spawnSyncOwned } from './spawn_owned.js'
import { killAllIfCommandLine, killIfCommandLine, tiedToHandles } from './kill_if_command_line.js'
import { reaperRecordPid } from './reaper_record.js'
import { pause, processLinesCarrying, processesCarrying } from './process_listing.js'
import { slash } from './hook-bash.js'

// Bound on every spawned hook or bash run in this file; a run that reaches it is killed and fails the row.
export const SPAWN_TIMEOUT_MS = 60_000
// One tag per run: the canary in the leftover check carries it, so the check proves the listing can see a process this run started.
export const RUN_TAG = String(100_000_000 + Math.floor(Math.random() * 900_000_000))
// Runs one bash script under the spawn bound. spawnSyncOwned ends every process the run started when the bound ends it (a timed-out run keeps its result only once the tree is verified ended); the run's pid file is ended too, but only when the helper throws, since a result it returns has nothing left to end.
export function runBashScript(script: string, owner: string): SpawnSyncReturns<string> {
  try {
    return spawnSyncOwned(GIT_BASH, [slash(script), RUN_TAG], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: owner, returnOnTimeout: true })
  } catch (err) {
    endRecordedTrees([path.join(owner, 'bash.pid')], owner)
    throw err
  }
}
// True while the process that started this test worker (the vitest runner) answers a signal-0 probe.
export const runnerAlive = (): boolean => {
  try {
    process.kill(process.ppid, 0)
    return true
  } catch {
    return false
  }
}

// Git Bash on Windows: a bare `bash` may be WSL's, so the Windows path is spelled out.
export const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
// Whether GIT_BASH has associative arrays, which run-all-checks.sh declares at its top (`declare -A`): macOS ships bash 3.2, where the hook stops on that line. Windows names Git Bash directly.
export const HOOK_BASH_HAS_ASSOC = process.platform === 'win32' || spawnSync(GIT_BASH, ['-c', 'declare -A probe', RUN_TAG], { encoding: 'utf8' }).status === 0
export const CAP_SCRIPT = fileURLToPath(new URL('../../.lefthook-scripts/prepush-cap.sh', import.meta.url))
export { slash }
// The grace the script ships, read from it so a change to the constant cannot pass unnoticed; the test below pins it.
export const SHIPPED_REAP_GRACE_S = ((): number => {
  const n = Number(/^REAP_GRACE_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('REAP_GRACE_S=<seconds> was not found in prepush-cap.sh')
  return n
})()
// The grace the rows run the hook with, passed as PREPUSH_REAP_GRACE_S: 8 s and not less, since the kill window is 5 s and a leg ended at the window's end must still fall inside the grace the rows assert. Every row bound reads this one value.
export const REAP_GRACE_S = 8
export const SHIPPED_KILL_WIN_S = ((): number => {
  const n = Number(/^CAP_KILL_WIN_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('CAP_KILL_WIN_S=<seconds> was not found in prepush-cap.sh')
  return n
})()

// One real git init and empty commit, made once and copied into each hook row's directory: every row needs only a repository with a HEAD for the hook's rev-parse calls, and each git start costs seconds on this host.
export let hookGitDir = ''
export const hookGitTemplate = (): string => {
  if (hookGitDir !== '') return hookGitDir
  const tpl = mkdtempSync(path.join(tmpdir(), 'tg-prepush-hookgit-'))
  try {
    expect(spawnSync('git', ['init', '-q'], { cwd: tpl, timeout: SPAWN_TIMEOUT_MS }).status).toBe(0)
    // The secrets leg scans HEAD's tree, so the commit carries the repo's gitleaks config (the leg fails without it).
    copyFileSync(fileURLToPath(new URL('../../.gitleaks.toml', import.meta.url)), path.join(tpl, '.gitleaks.toml'))
    expect(spawnSync('git', ['add', '--', '.gitleaks.toml'], { cwd: tpl, timeout: SPAWN_TIMEOUT_MS }).status).toBe(0)
    expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'init'], { cwd: tpl, timeout: SPAWN_TIMEOUT_MS }).status).toBe(0)
  } catch (e) {
    // A failed init or commit leaves hookGitDir unset, so the afterAll below would never remove this directory.
    rmSync(tpl, { recursive: true, force: true })
    throw e
  }
  hookGitDir = path.join(tpl, '.git')
  return hookGitDir
}

// Ends the process tree of every process whose live command line carries `tag`, so a stub a run tagged is ended even after its owner is gone; Windows only.
export function endTreesCarryingTag(tag: string): void {
  if (process.platform !== 'win32') return
  const q = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' -and $_.ProcessId -ne $PID }).ProcessId`], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
  const pids = (q.stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1)
  killAllIfCommandLine(pids, (commandLine) => commandLine.includes(tag), { tree: true })
}

// Ends the process tree of each pid a test recorded in a pid file. A pid is ended only while its command line, read right now, is a bash that names the row's own temp directory (`owner`): a bash alone is not proof, since Windows hands a freed pid to the next process it starts and a recorded winpid goes stale when a forked bash execs, so a recorded pid can now be an unrelated session's bash. The tree goes with it, since a plain kill leaves the children behind on Windows. A hook run the spawn timeout ended lost only its top bash: every process still naming the row's unique directory in its command line is the row's own, and holds the directory (EPERM on removal). Windows only; elsewhere the process group ends with the spawn. `held` are children the row itself spawned: when the command-line query fails under load, the live handle proves identity.
export function endRecordedTrees(pidFiles: string[], owner: string, held: ChildProcess[] = []): void {
  const tag = path.basename(owner)
  for (const file of pidFiles) {
    if (!existsSync(file)) continue
    const pid = Number(readFileSync(file, 'utf8').trim())
    if (!Number.isInteger(pid)) continue
    killIfCommandLine(pid, (commandLine) => /bash/i.test(commandLine) && commandLine.includes(tag), { tree: true, tied: tiedToHandles(held) })
  }
}

// The rows below are gated on HOOK_BASH_HAS_ASSOC: the hook cannot start on a bash without associative arrays.
export const bashAvailable = (process.platform !== 'win32' || existsSync(GIT_BASH)) && HOOK_BASH_HAS_ASSOC

export const REPO = fileURLToPath(new URL('../..', import.meta.url))
// The stop fires as an event, not on the clock. The hook's start-up and planning are about 25 process starts before the first leg, 0.1 s each on a quiet host and 2 to 3 s each on this loaded Windows one (a stop timed against that start-up fired before any leg began, 2026-10-27), so a stub leg ends the watchdog by TERM once it has started: the watchdog's own TERM trap exits it, which wait_legs reads as the stop. HOOK_STOP_S is only the watchdog's own deadline, set past anything a row reaches.
export const HOOK_STOP_S = 300
export const POST_STOP_S = 2
// Bash start-up before the hook's first line and process exit after its EXIT trap run outside the hook's clock, and the hook forks about six more processes after the stop (the reused-lines grep, the outcome record, the cut report) that no clock bounds, up to 3 s each on a loaded Windows host; this is that slack, stated, not measured.
export const SPAWN_SLACK_S = 20
// The TERM wait and the cleanup the rows run with: the lowered values runHook passes as PREPUSH_TERM_WAIT_S and PREPUSH_STOP_CLEANUP_S, each at or below its shipped value.
export const TERM_S = 3
export const CLEAN_S = STOP_CLEANUP_S
// From the event to the hook's return: the post-stop allowance, the TERM wait, the cleanup the hook keeps for itself, plus the spawn slack. A hook that waited for a stopped leg takes that leg's whole sleep, far past this.
export const TAIL_BOUND_S = POST_STOP_S + TERM_S + CLEAN_S + SPAWN_SLACK_S
export const LEGS = [
  { file: 'run-typecheck.sh', leg: 'typecheck', env: 'STUB_TYPECHECK_S' },
  { file: 'run-ts-checks.sh', leg: 'ts-checks', env: 'STUB_TS_CHECKS_S' },
  { file: 'run-test.sh', leg: 'tests', env: 'STUB_TESTS_S' },
  { file: 'wsl-test.sh', leg: 'wsl-test', env: 'STUB_WSL_S' },
] as const
export let dir = ''
export let stubs = ''
export let leftLegs = false
export const noteLeftLegs = (): void => {
  leftLegs = true
}
// Set when a run's hook gave up on a cleanup process: one that never came up has no record to await, so the row ends whatever still names its directory.
export let lostReaper = false
export let leftHung = false
export const noteLeftHung = (): void => {
  leftHung = true
}
// How long the hung node stub sleeps: past the tail bound, so a hook that waits for it fails the bound.
export const HANG_S = 80

export const stubSource = (leg: (typeof LEGS)[number], ignoresTerm: boolean): string =>
  [
    '#!/usr/bin/env bash',
    `echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"$STUB_DIR/${leg.leg}.pid"`,
    // The tests stub's own pid in bash's numbering (the hook's PID_OF for that leg), for the wait above.
    leg.leg === 'tests' ? 'echo $$ >"$STUB_DIR/tests.shell"' : '',
    ignoresTerm ? "trap '' TERM" : '',
    // Echoes the skip line: FORMAT-DERIVED wsl-test.sh:16 (emulated timing) prints it; :85 repeats it.
    leg.leg === 'wsl-test' ? 'if [[ -n "${STUB_WSL_SKIP:-}" ]]; then echo "$STUB_WSL_SKIP"; fi' : '',
    // Every wait in the stub goes through this: it is bounded, and ends at once when the row's directory or the stub's parent is gone.
    'wait_for() { for ((i = 0; i < 120; i++)); do "$@" && return 0; [[ -d "$STUB_DIR" ]] && kill -0 "$PPID" 2>/dev/null || exit 1; sleep 1; done; return 1; }',
    // The leg named by STUB_FIRE_STOP fires the stop once it is running, then sleeps like any other leg. With STUB_FIRE_AFTER_TESTS the firing leg waits for the tests leg's done file and then for its pid to be gone, which is the hook having reaped it in its wait, before the stop comes.
    `if [[ "\${STUB_FIRE_STOP:-}" == "${leg.leg}" && "\${STUB_FIRE_AFTER_TESTS:-}" == "1" ]]; then`,
    // Both waits are bounded; what they saw is left for the row to assert.
    '  tests_gone() { ! kill -0 "$(cat "$STUB_DIR/tests.shell")" 2>/dev/null; }',
    '  wait_for test -e "$STUB_DIR/tests.done" || { echo never-done >"$STUB_DIR/tests.state"; exit 1; }',
    '  if wait_for tests_gone; then echo reaped; else echo alive; fi >"$STUB_DIR/tests.state"',
    'fi',
    `if [[ "\${STUB_FIRE_STOP:-}" == "${leg.leg}" ]]; then`,
    // STUB_AWAIT_DONE names the legs whose done marker the firing stub waits for, so the stop comes after they end.
    '  for w in ${STUB_AWAIT_DONE:-}; do wait_for test -e "$STUB_DIR/$w.done" || exit 1; done',
    // The watchdog's pid is read first, so the instant recorded is followed only by builtins up to the signal: a slow fork in the stub is not part of the hook's tail. STUB_FORK_DELAY stands in for a fork that takes that many seconds on an overloaded host.
    '  hard_pid="$(sleep "${STUB_FORK_DELAY:-0}"; cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"',
    // Records whether the pid the stop is sent to is a live watchdog: an exited pid there also reads as the stop, so the rows check this.
    '  if kill -0 "$hard_pid" 2>/dev/null; then echo live >"$STUB_DIR/watchdog.state"; else echo gone >"$STUB_DIR/watchdog.state"; fi',
    '  printf "%s\\n" "$EPOCHREALTIME" >"$STUB_DIR/fired.epoch"',
    // A stop is USR1: the watchdog writes the flag then exits, which wait_legs reads as the stop. A TERM would exit with no flag, an early death.
    '  kill -USR1 "$hard_pid"',
    'fi',
    // STUB_EARLY_KILL_LEG ends the watchdog by TERM, which exits with no flag: an early death. STUB_EARLY_KILLS counts the kills; each waits for the restarted watchdog's pid first.
    `if [[ "\${STUB_EARLY_KILL_LEG:-}" == "${leg.leg}" ]]; then`,
    '  for ((k = 1; k <= ${STUB_EARLY_KILLS:-1}; k++)); do',
    '    old="$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"',
    '    kill -TERM "$old"',
    '    (( k < ${STUB_EARLY_KILLS:-1} )) || break',
    '    for ((i = 0; i < 60; i++)); do [[ "$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)" != "$old" ]] && break; sleep 1; done',
    '  done',
    'fi',
    `sleep "\${${leg.env}:-0}"`,
    `: >"$STUB_DIR/${leg.leg}.done"`,
    '',
  ].join('\n')

// tailS: seconds from the stub's stop event to the hook's return, or null when no stub fired one. A hook row has no wall-clock budget of its own: the hook's start-up is bounded by the hard stop it runs under, so the row may take that stop and the tail, as a hang guard (vitest's 60 s default is for rows that spawn one short script).
export const HOOK_ROW_TIMEOUT_MS = (HOOK_STOP_S + TAIL_BOUND_S) * 1000
export const hookRow = (name: string, fn: () => void, onlyWindows = false): void => {
  it.skipIf(!bashAvailable || (onlyWindows && process.platform !== 'win32'))(name, fn, HOOK_ROW_TIMEOUT_MS)
}

// What the firing stub saw of the tests leg when it fired the stop: reaped, alive, or absent when it never looked.
export const testsLegState = (): string => (existsSync(path.join(stubs, 'tests.state')) ? readFileSync(path.join(stubs, 'tests.state'), 'utf8').trim() : 'absent')

// What the firing stub saw of the watchdog pid it signalled: live, gone, or absent when the stub never reached that line.
export const watchdogState = (): string => (existsSync(path.join(stubs, 'watchdog.state')) ? readFileSync(path.join(stubs, 'watchdog.state'), 'utf8').trim() : 'absent')
// `expectSignal` names a signal death the row causes on purpose (a hook killed outright); any other signal still throws from spawnSyncOwned.
export const runHook = (extra: Record<string, string>, timeoutMs: number = HOOK_ROW_TIMEOUT_MS, expectSignal?: NodeJS.Signals, untagged?: boolean): { status: number | null; out: string; elapsedS: number; tailS: number | null; timedOut: boolean } => {
  const env: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(PREPUSH_|TG_PREPUSH_|STUB_)/.test(k) && !(extra.PATH !== undefined && /^path$/i.test(k))) env[k] = v
  }
  Object.assign(env, {
    PREPUSH_HARD_STOP_S: String(HOOK_STOP_S),
    PREPUSH_POST_STOP_S: String(POST_STOP_S),
    PREPUSH_TERM_WAIT_S: String(TERM_S),
    PREPUSH_STOP_CLEANUP_S: String(CLEAN_S),
    PREPUSH_REAP_GRACE_S: String(REAP_GRACE_S),
    TG_PREPUSH_WSL: '0',
    PREPUSH_FAILED_STORE: slash(path.join(dir, 'store', 'last-failed.json')),
    TMPDIR: slash(path.join(dir, 'tmp')),
    STUB_DIR: slash(stubs),
    ...extra,
  })
  // Appended so a real gitleaks wins; the secret leg refuses to run without one, and CI has none.
  const gitleaksBin = path.join(dir, 'gitleaks-bin')
  mkdirSync(gitleaksBin, { recursive: true })
  writeFileSync(path.join(gitleaksBin, 'gitleaks'), '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(path.join(gitleaksBin, 'gitleaks'), 0o755)
  const pathKey = Object.keys(env).find((k) => /^path$/i.test(k)) ?? 'PATH'
  env[pathKey] = `${env[pathKey] ?? ''}${path.delimiter}${slash(gitleaksBin)}`
  mkdirSync(path.join(dir, 'tmp'), { recursive: true })
  const started = Date.now()
  // Output goes to a file, not a pipe: spawnSync on a pipe waits for every process that inherited it, so a stray survivor would turn the hook's own return time into a timeout; the file measures the hook's own exit.
  const outFile = path.join(dir, 'hook.out')
  const outFd = openSync(outFile, 'w')
  // spawnSyncOwned ends the hook's whole tree before it returns a timed-out result, so the row's cleanup below only has to note that legs may have been left.
  const r = spawnSyncOwned(GIT_BASH, [slash(path.join(dir, '.lefthook-scripts', 'run-all-checks.sh'))], { cwd: dir, env, stdio: ['ignore', outFd, outFd], timeout: timeoutMs, traceDir: dir, returnOnTimeout: true, expectSignal, untagged })
  closeSync(outFd)
  const ended = Date.now()
  if (r.error) leftLegs = true
  if (/the cleanup process (did not come up|was not up|exited before it started)/.test(readFileSync(outFile, 'utf8'))) lostReaper = true
  const firedFile = path.join(stubs, 'fired.epoch')
  const tailS = existsSync(firedFile) ? ended / 1000 - Number(readFileSync(firedFile, 'utf8').trim()) : null
  // With no fired.epoch the tail is unknown: lead the output with that and the stubs listing, so a failing row shows what the stubs did; prepended so the legs line stays last.
  const noTail = tailS === null ? `fired.epoch absent; stubs dir: ${readdirSync(stubs).join(', ')}\n` : ''
  return { status: r.status, out: noTail + readFileSync(outFile, 'utf8'), elapsedS: (ended - started) / 1000, tailS, timedOut: r.error !== undefined }
}

// The seam for the two rows below is a node stub first on PATH (the hook runs node by name): it hangs only the duration-record call (test-durations.mjs --record) and passes every other call to the real node, so the hook's own fork is what stalls. It records its pid so the afterEach can end a hang the hook failed to end.
export const hangingNode = (fires: boolean, gatedKill = false): Record<string, string> => {
  const bin = path.join(dir, 'nodebin')
  mkdirSync(bin)
  writeFileSync(
    path.join(bin, 'node'),
    [
      '#!/usr/bin/env bash',
      'case "$*" in',
      '  *test-durations.mjs*--record*)',
      '    echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"$STUB_DIR/hung.pid"',
      '    if [[ "$STUB_NODE_FIRE" == "1" ]]; then',
      '      printf "%s\\n" "$EPOCHREALTIME" >"$STUB_DIR/fired.epoch"',
      '      kill -USR1 "$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"',
      '    fi',
      '    : >"$STUB_DIR/real-kill"',
      `    sleep ${HANG_S}`,
      '    exit 0 ;;',
      'esac',
      'exec "$REAL_NODE" "$@"',
      '',
    ].join('\n'),
    // Executable, or PATH lookup skips the stub on POSIX and the real node runs.
    { mode: 0o755 },
  )
  // A gated taskkill ends nothing until the hung node stub has started (the file real-kill), so the stop's own kill leaves the legs alive and only the later kills end them.
  if (gatedKill) {
    writeFileSync(path.join(bin, 'taskkill'), ['#!/usr/bin/env bash', 'if [[ -e "$STUB_DIR/real-kill" ]]; then exec /c/Windows/System32/taskkill.exe "$@"; fi', 'exit 0', ''].join('\n'))
  }
  return { PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}`, REAL_NODE: slash(process.execPath), STUB_NODE_FIRE: fires ? '1' : '0' }
}

// The planning call a row stops at: a win selection or filter, its second call, or the WSL selection.
export type PlanStop = 'select' | 'select2' | 'filter' | 'filter2' | 'wsl-select'

// Node stub for the planning rows: fires the stop at STUB_NODE_STOP_AT once typecheck, lint and the secret scan are done, so none of them is what fails the push. HAND-DERIVED from the argument order of the calls in prepush-focus.sh and run-all-checks.sh. The real secret scan writes no done marker, so it is stubbed here too. What the stub did is left in plan.state: a stub that cannot fire ends its call, so the hook runs on and the row fails by name.
export const planningNode = (stopAt: PlanStop): Record<string, string> => {
  const bin = path.join(dir, 'planbin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(dir, '.lefthook-scripts', 'secrets-push.sh'), '#!/usr/bin/env bash\n: >"$STUB_DIR/secrets.done"\n')
  writeFileSync(
    path.join(bin, 'node'),
    [
      '#!/usr/bin/env bash',
      'for last in "$@"; do :; done',
      'fire() {',
      '  for w in typecheck ts-checks secrets; do',
      '    for ((i = 0; i < 30; i++)); do [[ -e "$STUB_DIR/$w.done" ]] && break; sleep 1; done',
      '    [[ -e "$STUB_DIR/$w.done" ]] || { echo "the $w leg never finished" >"$STUB_DIR/plan.state"; exit 1; }',
      '  done',
      '  kill -USR1 "$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)" || { echo "no watchdog to stop" >"$STUB_DIR/plan.state"; exit 1; }',
      '  echo fired >"$STUB_DIR/plan.state"',
      `  sleep 300.${RUN_TAG}`,
      '  exit 0',
      '}',
      'case "$*" in',
      '  *prepush-select.mjs*)',
      '    call=select',
      '    if [[ -n "$last" ]]; then call=select2; elif [[ "$3" == wsl ]]; then call=wsl-select; fi',
      '    if [[ "$call" == "$STUB_NODE_STOP_AT" ]]; then fire; fi',
      '    printf "FOCUS\\t%s\\n%s\\n" "one file" "tests/example.test.ts"',
      '    exit 0 ;;',
      '  *prepush-green.mjs*)',
      '    call=filter',
      '    case "$last" in *.more) call=filter2 ;; esac',
      '    if [[ "$call" == "$STUB_NODE_STOP_AT" ]]; then fire; fi',
      '    printf "tests/example.test.ts\\n" >"$last"',
      '    exit 0 ;;',
      'esac',
      'exec "$REAL_NODE" "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  return { PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}`, REAL_NODE: slash(process.execPath), STUB_NODE_STOP_AT: stopAt }
}
// What the planning stub did: fired, why it could not fire, or that the hook never made the call it waits for.
export const planningState = (): string => (existsSync(path.join(stubs, 'plan.state')) ? readFileSync(path.join(stubs, 'plan.state'), 'utf8').trim() : 'the planning call was never made')

// The Windows pid of the cleanup process, from the first line of its record beside the failed-store.
export const reaperWinpid = (): number => reaperRecordPid(reaperRecord()) ?? 0
export const reaperRecord = (): string => {
  const record = path.join(dir, 'store', 'reaper-last.txt')
  return existsSync(record) ? readFileSync(record, 'utf8') : ''
}
// A seconds stamp the cleanup process wrote on its own clock ("hook gone: 41", "exit: 53"), or null when the record has none.
export const reaperStamp = (name: string): number | null => {
  const m = new RegExp(`^${name}: (\\d+)$`, 'm').exec(reaperRecord())
  return m === null ? null : Number(m[1])
}
export const goneWithin = (pid: number, limitS: number): boolean => {
  const until = Date.now() + limitS * 1000
  const up = (): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  while (up() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  return !up()
}

// Used only by the surviving-leg row below: either notice proves the tail deadline passed before the node fork was needed (the fork was ended at the deadline, or a slow stop kill used the whole tail first and it was skipped), and that row's subject is the surviving leg being ended, not which tail branch ran.
export const TAIL_PASSED_FOR_NODE = /the hard stop left no time for 'node'|no time left after the hard stop, so 'node' was skipped/

/** Registers the per-row setup and teardown; call it first inside the describe. */
export function useHookRows(): void {
  // The stub rows start a sleep tagged with RUN_TAG, so this sweep ends a stub a hook left running even when the row's own checks miss it. It runs once after the describe, not after each row: each run lists every process on the host through PowerShell, which costs seconds per row. A stub a row leaves unrecorded runs until then; the row's own afterEach ends the legs it records.
  afterAll(() => endTreesCarryingTag(RUN_TAG))

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-hook-'))
    stubs = path.join(dir, 'stubs')
    mkdirSync(stubs)
    cpSync(path.join(REPO, '.lefthook-scripts'), path.join(dir, '.lefthook-scripts'), { recursive: true })
    cpSync(path.join(REPO, 'scripts'), path.join(dir, 'scripts'), { recursive: true })
    // `gitleaks git .` reads the config from the working tree, as in a real checkout.
    cpSync(path.join(REPO, '.gitleaks.toml'), path.join(dir, '.gitleaks.toml'))
    for (const leg of LEGS) {
      writeFileSync(path.join(dir, '.lefthook-scripts', leg.file), stubSource(leg, leg.leg === 'wsl-test'))
    }
    cpSync(hookGitTemplate(), path.join(dir, '.git'), { recursive: true })
  })

  afterEach(() => {
    // Only a run that did not return (or a leg known to survive its kill) can leave a live leg; a leg the hook ended is not signalled again, since its pid may be reused. The sentinel of the unkillable leg row: its stub loops while the file exists, so removing it lets the stub end by itself.
    rmSync(path.join(stubs, 'unkillable'), { force: true })
    if (leftLegs) endRecordedTrees(LEGS.map((leg) => path.join(stubs, `${leg.leg}.pid`)), dir)
    leftLegs = false
    if (leftHung) endRecordedTrees([path.join(stubs, 'hung.pid')], dir)
    leftHung = false
    if (lostReaper) endTreesCarryingTag(path.basename(dir))
    lostReaper = false
    // The cleanup process cds to / and holds no file here, so a lingering one is invisible to the removal below: its exit is awaited by pid as an event (the row's hang guard bounds the wait, not its verdict), and its record says which bound ended it, so host load moves neither.
    const reaper = reaperWinpid()
    const reaperGone = reaper > 1 ? goneWithin(reaper, HOOK_ROW_TIMEOUT_MS / 1000) : true
    const gone = reaperStamp('hook gone')
    const exited = reaperStamp('exit')
    const recorded = reaperRecord()
    rmSync(dir, { recursive: true, force: true })
    expect(reaperGone, `the cleanup process ${reaper} never exited`).toBe(true)
    if (reaper > 1 && reaperGone) {
      expect(gone, `the cleanup process ${reaper} wrote no "hook gone" stamp\n${recorded}`).not.toBeNull()
      expect(exited, `the cleanup process ${reaper} wrote no "exit" stamp\n${recorded}`).not.toBeNull()
    }
    // The verdict is which bound ended it, not how many seconds a pass took: a busy host can stretch the last pass, but only a grace that is not checked leaves the exit to the backstop.
    expect(recorded, 'the cleanup process ignored its grace and ran on to its backstop').not.toContain('backstop:')
    // A row whose cleanup ended the runner shows up as a vitest run that exits 0 with no summary; this names the row instead, while the worker still lives to say so.
    expect(runnerAlive(), `the vitest runner (pid ${process.ppid}) was ended during this row`).toBe(true)
  })
}

/** Registers the file-level cleanup and leftover check. */
export function useSmokeCanary(): void {
  // Non-vacuity first: a canary carrying this run's tag must show in the listing, or the check for leftovers below passes for nothing; then no process carrying the tag may remain.
  afterAll(() => {
    if (hookGitDir !== '') rmSync(path.dirname(hookGitDir), { recursive: true, force: true })
    const canary = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', RUN_TAG], { stdio: 'ignore', windowsHide: true })
    const canaryPid = canary.pid ?? 0
    try {
      let listed = false
      for (let n = 0; n < 40 && !listed; n++) {
        listed = processesCarrying(RUN_TAG).includes(canaryPid)
        if (!listed) pause(250)
      }
      expect(listed, 'the process listing never showed the canary carrying this run tag, so the check for leftovers would pass for nothing').toBe(true)
    } finally {
      if (canaryPid > 1) killIfCommandLine(canaryPid, (c) => c.includes(RUN_TAG), { tree: true })
    }
    let left: number[] = []
    let leftLines: string[] = []
    for (let n = 0; n < 40; n++) {
      leftLines = processLinesCarrying(RUN_TAG)
      left = leftLines.map((line) => Number(line.split(/\s+/)[0]))
      if (left.length === 0) break
      pause(250)
    }
    expect(left, `processes started by this run are still running: ${leftLines.join(' | ')}`).toEqual([])
  }, 120_000)
}
