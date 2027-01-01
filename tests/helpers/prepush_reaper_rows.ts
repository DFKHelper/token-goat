/** The driver and stubs the prepush_reaper*.test.ts files share: the state directory, the per-row hooks and the leftover check. */
import path from 'node:path'
import { type SpawnSyncReturns, spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, expect } from 'vitest'
import { queryProcessCommandLine } from '../../src/resident_process.js'
import { endRowsProcesses, killIfCommandLine, type RowSweep } from './kill_if_command_line.js'
import { pause, processLinesCarrying, processesCarrying } from './process_listing.js'
import { spawnSyncOwned } from './spawn_owned.js'
import { slash } from './hook-bash.js'

export const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
export const CAP_SCRIPT = fileURLToPath(new URL('../../.lefthook-scripts/prepush-cap.sh', import.meta.url))
export const REAPER_SCRIPT = fileURLToPath(new URL('../../.lefthook-scripts/prepush-reaper.sh', import.meta.url))
export const PROC_SCRIPT = fileURLToPath(new URL('../../.lefthook-scripts/prepush-proc.sh', import.meta.url))
export const REPO = fileURLToPath(new URL('../..', import.meta.url))
export { slash }
export const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
// Bound on the driver: it starts the cleanup process (5 one-second ticks at most), waits up to 30 s for its leg and up to 60 s more for a record line, and every fork costs seconds on a loaded host.
export const SPAWN_TIMEOUT_MS = 240_000
// The grace the script ships, read from it so a change to the constant cannot pass unnoticed; the test below pins it.
export const SHIPPED_REAP_GRACE_S = ((): number => {
  const n = Number(/^REAP_GRACE_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('REAP_GRACE_S=<seconds> was not found in prepush-cap.sh')
  return n
})()
// The kill window every driver run sets, read from the script so the shipped value stays pinned below.
export const SHIPPED_KILL_WIN_S = ((): number => {
  const n = Number(/^CAP_KILL_WIN_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('CAP_KILL_WIN_S=<seconds> was not found in prepush-cap.sh')
  return n
})()
export const REAP_GRACE_S = 8
// The cleanup process's own exit lies this far past the last leg it ends: its confirm ticks and the removal of its directory.
export const REAP_EXIT_SLACK_S = 5
// One tag per run: each sleep this file starts carries `300.<RUN_TAG><row>`, so a sweep finds it by its command line even when its owner died before it recorded the pid.
export const RUN_TAG = String(100_000_000 + Math.floor(Math.random() * 900_000_000))

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** True once `done()` holds. It waits for that event, not for a stretch the script's grace sets: EVENT_WAIT_MS only ends a wait that never completes, so a slow host moves the finish and not the verdict. */
export const untilEvent = (done: () => boolean): boolean => {
  const until = Date.now() + EVENT_WAIT_MS
  while (!done() && Date.now() < until) pause(200)
  return done()
}

/** True once the process is gone; a process Windows is still tearing down counts as alive. */
export const untilGone = (pid: number): boolean => untilEvent(() => !alive(pid))

/** True once `pid` is gone, or answers with a command line that `isOurs` rejects: a freed Windows pid is handed to the next process started, so on a busy host a pid-only probe sees a stranger and reports our process still running. An unreadable command line counts as alive. */
export const untilOurProcessGone = (pid: number, isOurs: (commandLine: string) => boolean): boolean => {
  const running = (): boolean => {
    if (!alive(pid)) return false
    const q = queryProcessCommandLine(pid)
    if (q.status === 'gone') return false
    return q.status === 'failed' || isOurs(q.commandLine)
  }
  return untilEvent(() => !running())
}

// The longest one wait for an event may last, only so a wait that never completes names its assertion before the row's own timeout (ROW_TIMEOUT_MS) ends it; it is no verdict on how long the event may take.
export const EVENT_WAIT_MS = 120_000
// A row's own bound: the driver's spawn bound plus three waits of the cleanup process's grace and exit slack (the leg, its tree, the cleanup process); a row with no leg past the hook takes a fraction of it.
export const ROW_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 3 * (REAP_GRACE_S + 2 * REAP_EXIT_SLACK_S) * 1000

export let dir = ''
export let tag = ''
// Every process a row may leave behind: its pid and the command-line pattern that proves it is ours.
export let tracked: Array<{ pid: number; ours: RegExp }> = []
// Set by a row that starts a driver or a watched run, so its afterEach sweeps the processes carrying its tag.
export let spawned = false
export const noteSpawned = (): void => {
  spawned = true
}
export let rowSeq = 0

export const file =(name: string): string => path.join(dir, name)
export const num = (name: string): number => Number(readFileSync(file(name), 'utf8').trim())
export const record = (): string => (existsSync(file('store/reaper-last.txt')) ? readFileSync(file('store/reaper-last.txt'), 'utf8') : '')
// A seconds stamp the cleanup process wrote on its own clock ("hook gone: 41", "exit: 53"), or null when the record has none.
export const stamp = (name: string): number | null => {
  const m = new RegExp(`^${name}: (\\d+)$`, 'm').exec(record())
  return m === null ? null : Number(m[1])
}
// The ticks (one-second waits) the cleanup process took between seeing the hook gone and exiting, counted by the process itself: a slow command lengthens the seconds between two stamps but never the ticks, so the count does not move with host load. NaN when the record lacks either count.
export const ticksAfterHookGone = (): number => {
  const at = (name: string): number => {
    const m = new RegExp(`^ticks at ${name}: (\\d+)$`, 'm').exec(record())
    return m === null ? Number.NaN : Number(m[1])
  }
  return at('exit') - at('hook gone')
}

// The leg: records its pid and the pid of an msys `sleep` it starts as a child (with its Windows pids where /proc has them), then waits; with LEG_HOLD_S it holds that long and exits on its own, leaving the sleep an orphan.
export const writeLeg = (): void => {
  writeFileSync(
    file('leg.sh'),
    [
      '#!/usr/bin/env bash',
      'w=$$; if [[ -r "/proc/$$/winpid" ]]; then read -r w <"/proc/$$/winpid"; fi',
      'echo "$w" >"$D/leg.winpid"',
      `sleep 300.${tag} 9<&- &`,
      's=$!',
      // A forked msys process takes a new Windows pid when it execs sleep, so the pid is read once /proc names sleep as the image.
      'en=""; n=0; while [[ "$en" != *sleep* ]] && (( n < 100 )); do if [[ -r "/proc/$s/exename" ]]; then read -r en <"/proc/$s/exename" || true; else en=sleep; fi; if [[ "$en" != *sleep* ]]; then sleep 0.2; fi; n=$((n + 1)); done',
      'sw=$s; if [[ -r "/proc/$s/winpid" ]]; then read -r sw <"/proc/$s/winpid"; fi',
      'echo "$sw" >"$D/sleep.winpid"',
      'echo "$s" >"$D/sleep.pid"',
      'if [[ -n "${LEG_HOLD_S:-}" ]]; then until [[ -e "$D/release" ]]; do sleep 1; done; exit 0; fi',
      'wait',
      '',
    ].join('\n'),
  )
  chmodSync(file('leg.sh'), 0o755)
}

// Runs one driver: it sources the cap, starts the leg through cap_register, waits until the leg's sleep exists, runs `extra`, writes the cleanup process's Windows pid and returns, which is the hook's exit. Returns once the driver has exited.
export const driverState = (): string => `\ndriver turns: ${existsSync(file('turns')) ? readFileSync(file('turns'), 'utf8').trim() : 'none'}\ndriver last step: ${existsSync(file('step')) ? readFileSync(file('step'), 'utf8').trim() : 'none'}\nreaper record:\n${record()}`
export const runDriver = (extra: string[], env: Record<string, string> = {}, graceS?: number, status = 0): void => {
  writeLeg()
  // With EXEC_AFTER_ANCHOR the fork execs once the leg is anchored, and ends when the driver exits.
  const legStart = env.EXEC_AFTER_ANCHOR ? '( until [[ -e "$D/exec-leg" ]] || ! kill -0 $$ 2>/dev/null; do sleep 0.05; done; [[ -e "$D/exec-leg" ]] && exec "$BASH" "$D/leg.sh" ) 9<&- &' : '"$BASH" "$D/leg.sh" 9<&- &'
  const lines = [
    'export D="$DRIVER_DIR"',
    'ROOT_DIR="$DRIVER_ROOT"',
    'LOG_DIR="$D/log"',
    'FAILED_STORE="$D/store/last-failed.json"',
    'PIDS=()',
    'HARD_FLAG=""',
    // Each step writes its name to $D/step before it runs, so a driver that ends or stalls names the statement it stood on in the failure text. It hands back the status it was called with, so an extra line that reads $? after its own step still sees the status of the command before the step.
    'step() { local rc=$?; printf "%s\\n" "$1" >"$D/step"; return "$rc"; }',
    'step source-cap',
    `source "${slash(CAP_SCRIPT)}"`,
    `REAP_GRACE_S=${graceS ?? REAP_GRACE_S}`,
    // A stub directory holding its own prepush-reaper.sh stands in for the cleanup process the cap starts.
    'if [[ -n "${STUB_REAPER_DIR:-}" ]]; then CAP_SELF_DIR="$STUB_REAPER_DIR"; fi',
    // A stub directory is put first on the PATH in the POSIX form: a Windows PATH list handed to Git Bash is not reliably searched in order.
    'if [[ -n "${STUB_BIN:-}" ]]; then if command -v cygpath >/dev/null 2>&1; then STUB_BIN=$(cygpath -u "$STUB_BIN"); fi; PATH="$STUB_BIN:$PATH"; fi',
    // With STUB_STATE_FILE set, the driver's exit writes the Windows pid of the cleanup process it started if the system still lists it, for a run that fails inside cap_reaper_start before it can write the pid itself; the test then judges that pid by its command line.
    'if [[ -n "${STUB_STATE_FILE:-}" ]]; then trap \'if [[ -r "/proc/${REAP_PID:-0}/winpid" ]]; then read -r w <"/proc/$REAP_PID/winpid"; echo "$w" >"$STUB_STATE_FILE"; fi\' EXIT; fi',
    // With TICK_GO_AT set, the driver counts its turns into $D/turns and, on turn TICK_GO_AT, writes $REAP_DIR/go and waits for the cleanup process to write up or to be gone. A stand-in that waits on go is then up after exactly that many turns: the count proves it outlasted the turn limit, with no clock.
    'if [[ -n "${TICK_GO_AT:-}" ]]; then cap_tick() { cap_tick_open; read -r -t "${TICK_S:-1}" -u 9 _ || true; TICKS=$((${TICKS:-0} + 1)); echo "$TICKS" >"$D/turns"; if (( TICKS == TICK_GO_AT )); then : >"$REAP_DIR/go"; until [[ -e "$REAP_DIR/up" ]] || ! kill -0 "$REAP_PID" 2>/dev/null; do sleep 0.05; done; fi; }; fi',
    // The hook starts no leg before the cleanup process is up, so the driver starts it first too.
    'step cap-reaper-start',
    'cap_reaper_start',
    'step leg-start',
    legStart,
    'LEG=$!',
    'PIDS+=("$LEG")',
    'step cap-register',
    'cap_register "$LEG"',
    ...(env.EXEC_AFTER_ANCHOR
      ? [
          't0=$SECONDS; until grep -qxF "anchored: $LEG" "$D/store/reaper-last.txt" 2>/dev/null || (( SECONDS - t0 >= 60 )); do sleep 0.1; done',
          'grep -qxF "anchored: $LEG" "$D/store/reaper-last.txt" 2>/dev/null || { echo "driver: anchored: $LEG never appeared in reaper-last.txt within 60 s" >&2; exit 1; }',
          ': >"$D/exec-leg"',
        ]
      : []),
    'step wait-sleep-pid',
    't0=$SECONDS; until [[ -s "$D/sleep.pid" ]] || (( SECONDS - t0 >= 30 )); do sleep 0.1; done',
    ...extra.map((l, i) => `step "extra line ${String(i + 1)} of ${String(extra.length)}"; ${l}`),
    'step record-reaper',
    'w=$REAP_PID; if [[ -r "/proc/$REAP_PID/winpid" ]]; then read -r w <"/proc/$REAP_PID/winpid"; fi',
    'echo "$w" >"$D/reaper.winpid"',
    'echo "$LEG" >"$D/leg.pid"',
    '',
  ]
  writeFileSync(file('driver.sh'), lines.join('\n'))
  const out = openSync(file('driver.out'), 'w')
  spawned = true
  let r: SpawnSyncReturns<Buffer>
  try {
    r = spawnSyncOwned(GIT_BASH, [slash(file('driver.sh'))], {
      env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')), ...env },
      stdio: ['ignore', out, out],
      timeout: SPAWN_TIMEOUT_MS,
      traceDir: dir,
    })
  } catch (e) {
    const said0 = existsSync(file('driver.out')) ? readFileSync(file('driver.out'), 'utf8') : ''
    throw new Error(`${(e as Error).message}\n${said0}${driverState()}`, { cause: e })
  } finally {
    closeSync(out)
    // Registered in a finally, so the afterEach ends what the driver started even when it throws before it returns.
    for (const n of ['leg.winpid', 'sleep.winpid', 'reaper.winpid']) {
      if (existsSync(file(n))) tracked.push({ pid: num(n), ours: n === 'reaper.winpid' ? /prepush-reaper/ : n === 'sleep.winpid' ? new RegExp(`sleep 300\\.${tag}`) : /leg\.sh/ })
    }
  }
  const said = readFileSync(file('driver.out'), 'utf8')
  // On failure the message also carries the cleanup process's last record and the driver's turn count, so a run that ends silently (an empty driver.out) still says where each process stood.
  const state = driverState()
  expect(r.error, `${said}${state}`).toBeUndefined()
  expect(r.status, `${said}${state}`).toBe(status)
}

// A cleanup process stand-in: it waits delayS seconds before it runs the real one (which writes `up`), or exits at once when delayS is empty.
export const writeStubReaper = (delayS: number | 'gate' | null): string => {
  const stub = file('stub-reaper')
  mkdirSync(stub)
  // 'gate': waits until the driver writes $REAP_DIR/go (its TICK_GO_AT turn), then runs the real one, so it is still starting for exactly that many turns.
  const wait = delayS === 'gate' ? ['until [[ -e "$2/go" ]]; do sleep 0.05; done'] : delayS === null ? [] : [`sleep ${delayS}`]
  const body = delayS === null ? ['exit 3'] : [...wait, `exec "$BASH" "${slash(REAPER_SCRIPT)}" "$@"`]
  const script = path.join(stub, 'prepush-reaper.sh')
  writeFileSync(script, ['#!/usr/bin/env bash', ...body, ''].join('\n'))
  chmodSync(script, 0o755)
  return slash(stub)
}

// Every taskkill hangs: a bash stub that writes its Windows pid to hung-taskkill.pids at once, then sleeps. The pid is written before anything can wait on it, so a row reads the file after an event it owns (the cleanup process's exit, the leg's end), never after a poll for the file.
export const writeHangTaskkill = (): string => {
  const bin = file('hangbin')
  mkdirSync(bin)
  const taskkill = path.join(bin, 'taskkill')
  writeFileSync(
    taskkill,
    ['#!/usr/bin/env bash', 'w=$$; if [[ -r "/proc/$$/winpid" ]]; then read -r w <"/proc/$$/winpid"; fi', 'echo "$w" >>"$DRIVER_DIR/hung-taskkill.pids"', `sleep 300.${tag} 9<&-`, ''].join('\n'),
  )
  chmodSync(taskkill, 0o755)
  return slash(bin)
}
export const hungTaskkillPids = (): number[] =>
  existsSync(file('hung-taskkill.pids'))
    ? readFileSync(file('hung-taskkill.pids'), 'utf8')
        .split('\n')
        .map((l) => Number(l.trim()))
        .filter((p) => Number.isInteger(p) && p > 1)
    : []
export const trackHungTaskkills = (): void => {
  for (const pid of hungTaskkillPids()) tracked.push({ pid, ours: /taskkill/i })
}

// A shadow of proc_id, sourced after the real one: the first read of the tracked sleep (DRIVER_SHADOW=first) or every read of it (DRIVER_SHADOW=always) comes back empty, as a failed /proc read does. Written in a file, so no backslash reaches a shell.
export const procShadow = (): string =>
  [
    'source() {',
    '  builtin source "$@" || return',
    '  if declare -F proc_id >/dev/null && ! declare -F real_proc_id >/dev/null; then',
    '    eval "$(declare -f proc_id | sed "s/^proc_id /real_proc_id /")"',
    '    proc_id() {',
    '      local m="" n=0',
    '      if [[ -r "$DRIVER_DIR/sleep.pid" ]]; then read -r m <"$DRIVER_DIR/sleep.pid" || true; fi',
    '      if [[ -n "$m" && "$1" == "$m" ]]; then',
    '        if [[ -r "$DRIVER_DIR/shadow-reads" ]]; then read -r n <"$DRIVER_DIR/shadow-reads" || n=0; fi',
    '        if [[ "${DRIVER_SHADOW:-}" == always || $n -lt 3 ]]; then echo $((n + 1)) >"$DRIVER_DIR/shadow-reads"; ST=""; PP=""; SS=""; return 0; fi',
    '      fi',
    '      real_proc_id "$@"',
    '    }',
    '  fi',
    '}',
    '',
  ].join('\n')
export const taskkillStub = (): string => {
  const bin = file('bin')
  mkdirSync(bin)
  const taskkill = path.join(bin, 'taskkill')
  writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(taskkill, 0o755)
  return bin
}

// The cleanup process's functions, sourced without its loop (REAP_SOURCE_ONLY) and driven directly, one line of "name=value" output per probe. `winpid_of` is redefined after the source to stand for what /proc answers.
export const runLib = (body: string[]): Record<string, string> => {
  // Recursive: a probe that does not call finish leaves the directory behind for the next call in the same row.
  mkdirSync(file('rd'), { recursive: true })
  const script = [
    'export REAP_SOURCE_ONLY=1',
    `source "${slash(REAPER_SCRIPT)}" "$$" "$DRIVER_DIR/rd" "$DRIVER_DIR/lib-record.txt" 0 30 5`,
    ...body,
    '',
  ].join('\n')
  writeFileSync(file('lib.sh'), script)
  const out = openSync(file('lib.out'), 'w')
  const r = spawnSyncOwned(GIT_BASH, [slash(file('lib.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
  closeSync(out)
  const said = readFileSync(file('lib.out'), 'utf8')
  expect(r.error, said).toBeUndefined()
  expect(r.status, said).toBe(0)
  const got: Record<string, string> = {}
  for (const l of said.split('\n')) {
    const m = /^([a-z_]+)=(.*)$/.exec(l)
    if (m !== null) got[m[1] as string] = m[2] as string
  }
  return got
}

// Two cleanup processes spun a core each for 7 to 13 hours past their hook and life limit (11-11, 11-17). The tick fix did not end the second pair, so the process is also bounded from outside and by its directory. The driver stays up as the parent (an orphaned stopped process is continued) and ends the hook last. `mid` runs once the cleanup process is up, then the driver waits for its exit.
export const runWatched = (life: number, mid: string[]): number | null => {
  const exitStamp = 'grep -q "^exit: " "$D/store/reaper-last.txt" 2>/dev/null && exit 0; '
  // Only a row with no mid step may pass on its exit stamp: a row with one never ran its step.
  const unseen = mid.length === 0 ? exitStamp : ''
  const lines = [
    'D="$DRIVER_DIR"',
    'mkdir -p "$D/rd" "$D/store"; : >"$D/rd/pids"; : >"$D/rd/requests"',
    `sleep 300.${tag} 9<&- &`,
    'O=$!',
    'trap \'kill -KILL "$O" 2>/dev/null\' EXIT',
    `"$BASH" "$REAPER" $O "$D/rd" "$D/store/reaper-last.txt" ${life} 2 2 </dev/null >/dev/null 2>&1 9<&- &`,
    'RP=$!',
    // Waits for the event the reaper writes (up) or for its death, never for a count of polls: a count expired under load before a slow start said it was up. The run's own spawn timeout bounds a reaper that never says either.
    'until [[ -s "$D/rd/up" ]] || ! kill -0 "$RP" 2>/dev/null; do sleep 0.2; done',
    // A reaper gone between two polls has removed its up file: only the life row passes on its exit stamp.
    `if read -r up_pid w <"$D/rd/up" 2>/dev/null && [[ -n "$up_pid" ]]; then echo "$w" >"$D/reaper.winpid"; else ${unseen}exit 4; fi`,
    ...mid,
    'n=0; while kill -0 "$up_pid" 2>/dev/null && (( n < 120 )); do sleep 0.5; n=$((n + 1)); done',
    '! kill -0 "$up_pid" 2>/dev/null || exit 5',
    '',
  ]
  writeFileSync(file('watched.sh'), lines.join('\n'))
  const env: NodeJS.ProcessEnv = { ...process.env, DRIVER_DIR: slash(dir), REAPER: slash(REAPER_SCRIPT) }
  env.TMPDIR = slash(file('tmp'))
  spawned = true
  let r: SpawnSyncReturns<Buffer>
  try {
    r = spawnSyncOwned(GIT_BASH, [slash(file('watched.sh'))], {
      env,
      stdio: 'ignore',
      timeout: SPAWN_TIMEOUT_MS,
      traceDir: dir,
    })
  } finally {
    // Tracked on every path, so a failed row still ends the cleanup process; the sleep it watches is ended by the afterEach sweep.
    if (existsSync(file('reaper.winpid'))) tracked.push({ pid: num('reaper.winpid'), ours: /prepush-reaper/ })
  }
  return r.status
}

// A mkfifo stand-in: for a cleanup process's own directory (its name carries tg-reap.) it records its Windows pid and sleeps past the row, so the start never reaches its up file; any other fifo goes to the real mkfifo. The sleep carries the row tag for the afterEach sweep.
export const writeStalledMkfifo = (): string => {
  const stub = file('stalled-mkfifo')
  mkdirSync(stub)
  const script = path.join(stub, 'mkfifo')
  writeFileSync(script, [
    '#!/usr/bin/env bash',
    'case "$*" in *tg-reap.*)',
    '  w=$$; if [[ -r "/proc/$$/winpid" ]]; then read -r w <"/proc/$$/winpid"; fi',
    `  echo "$w" >"${slash(file('stalled.winpid'))}"`,
    `  sleep 300.${tag}`,
    '  ;;',
    'esac',
    'exec /usr/bin/mkfifo "$@"',
    '',
  ].join('\n'))
  chmodSync(script, 0o755)
  return slash(stub)
}

// A tick of the cap's loop waits one second whether or not its fifo opens: a read that returns at once would spin the loop until the hard stop. The sleep stand-in logs each second it is asked for, so the count is an event, not a clock.
export const runTicks = (failFifo: boolean, ticks: number): number => {
  const bin = file(failFifo ? 'tick-bin-fail' : 'tick-bin-ok')
  mkdirSync(bin)
  if (failFifo) writeFileSync(path.join(bin, 'mkfifo'), '#!/usr/bin/env bash\nexit 1\n')
  writeFileSync(path.join(bin, 'sleep'), `#!/usr/bin/env bash\necho "$1" >>"${slash(file('tick-sleeps.log'))}"\n`)
  chmodSync(path.join(bin, 'sleep'), 0o755)
  if (failFifo) chmodSync(path.join(bin, 'mkfifo'), 0o755)
  writeFileSync(
    file('tick.sh'),
    [
      'D="$DRIVER_DIR"',
      'ROOT_DIR="$DRIVER_ROOT"',
      'LOG_DIR="$D/log"',
      'FAILED_STORE="$D/store/last-failed.json"',
      'PIDS=()',
      'HARD_FLAG=""',
      'if command -v cygpath >/dev/null 2>&1; then STUB_BIN=$(cygpath -u "$STUB_BIN"); fi',
      'PATH="$STUB_BIN:$PATH"',
      `source "${slash(CAP_SCRIPT)}"`,
      `for i in $(seq 1 ${ticks}); do cap_tick; done`,
      'echo "ticks done"',
      '',
    ].join('\n'),
  )
  const out = openSync(file('driver.out'), 'w')
  const r = spawnSyncOwned(GIT_BASH, [slash(file('tick.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), STUB_BIN: slash(bin), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
  closeSync(out)
  const said = readFileSync(file('driver.out'), 'utf8')
  expect(r.status, said).toBe(0)
  expect(said).toContain('ticks done')
  return existsSync(file('tick-sleeps.log')) ? readFileSync(file('tick-sleeps.log'), 'utf8').trim().split('\n').length : 0
}

// Rows that started a process; sweepDeferredRows ends their leftovers once per file.
const deferredRows: Array<{ sweep: RowSweep; dir: string; tag: string }> = []

/** Registers the per-row setup and teardown; call it first inside the describe. */
export function useReaperRows(): void {

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-reaper-'))
    mkdirSync(path.join(dir, 'tmp'))
    mkdirSync(path.join(dir, 'log'))
    rowSeq += 1
    tag = `${RUN_TAG}${String(rowSeq).padStart(3, '0')}`
    tracked = []
    spawned = false
  })
  afterEach(() => {
    try {
      try {
        // A tracked pid that has already exited needs no command-line query: on Windows each query starts PowerShell, and killing an exited pid is a no-op.
        for (const t of tracked) if (t.pid > 1 && alive(t.pid)) killIfCommandLine(t.pid, (c) => t.ours.test(c), { tree: true })
      } finally {
        // A row that started a process is left to sweepDeferredRows, which runs once per file.
        if (spawned) deferredRows.push({ sweep: { tagNeedle: `300.${tag}`, dirNeedle: path.basename(dir) }, dir, tag })
      }
    } finally {
      if (!spawned) rmSync(dir, { recursive: true, force: true })
    }
    // A row whose cleanup ended the runner shows up as a vitest run that exits 0 with no summary; this names the row instead, while the worker still lives to say so.
    expect(alive(process.ppid), `the vitest runner (pid ${process.ppid}) was ended during this row`).toBe(true)
  }, ROW_TIMEOUT_MS)
}

/** Ends the deferred rows' leftovers, then removes their directories; the file's canary calls this first. */
export function sweepDeferredRows(): void {
  const rows = deferredRows.splice(0)
  try {
    if (rows.length > 0) endRowsProcesses(rows.map((row) => row.sweep))
  } catch (err) {
    const table = processLinesCarrying('')
    const listed = rows.filter((row) => table.some((line) => line.includes(row.sweep.tagNeedle) || line.includes(row.sweep.dirNeedle)))
    throw new Error(`the row sweep failed; rows still listed: ${listed.map((row) => row.tag).join(', ') || 'none'}`, { cause: err })
  } finally {
    for (const row of rows) rmSync(row.dir, { recursive: true, force: true })
  }
}

/** Registers the file-level leftover check. */
export function useReaperCanary(): void {
  // Non-vacuity first: a canary carrying this run's tag must show in the listing, or the check for leftovers below passes for nothing; then no process carrying the tag may remain.
  afterAll(() => {
    // Deferred rows are swept first, so the leftover check below sees only this run's canary.
    sweepDeferredRows()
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
    let left: string[] = []
    for (let n = 0; n < 40; n++) {
      left = processLinesCarrying(RUN_TAG)
      if (left.length === 0) break
      pause(250)
    }
    // The last three digits of the tag after the run tag are the row's number; each line is "pid command line", so the leftover is named with its row.
    const named = left.map((line) => {
      const row = new RegExp(`${RUN_TAG}(\\d{3})`).exec(line)
      return `${row === null ? 'row unknown' : `row ${Number(row[1])}`}: ${line}`
    })
    expect(named, `processes started by this run are still running:\n${named.join('\n')}`).toEqual([])
  }, ROW_TIMEOUT_MS)
}
