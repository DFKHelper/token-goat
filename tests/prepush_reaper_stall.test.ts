/** Further rows of prepush_reaper.test.ts, split so no one file holds a worker for long; the setup is in helpers/prepush_reaper_rows.ts. */
import path from 'node:path'
import { type SpawnSyncOptions, type SpawnSyncReturns, spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { killAllIfCommandLine } from './helpers/kill_if_command_line.js'
import { processesCarrying } from './helpers/process_listing.js'
import { ownedListingCount, spawnSyncOwned } from './helpers/spawn_owned.js'
import { reaperRecordPid } from './helpers/reaper_record.js'
import { GIT_BASH, CAP_SCRIPT, REAPER_SCRIPT, PROC_SCRIPT, REPO, slash, bashAvailable, SPAWN_TIMEOUT_MS, REAP_GRACE_S, alive, untilEvent, untilGone, ROW_TIMEOUT_MS, dir, tag, tracked, noteSpawned, file, num, record, runDriver, runLib, runWatched, writeStalledMkfifo, runTicks, useReaperRows, useReaperCanary } from './helpers/prepush_reaper_rows.js'

// The row's own sweep ends the cleanup process as soon as the row returns, so a row about a step first waits for that process to finish, then reads what it left: no sleep here ends by itself in time, so one still listed was not ended by the stop.
const expectStepsEnded = (): void => {
  expect(untilGone(num('reaper.winpid')), 'the cleanup process did not exit').toBe(true)
  expect(record(), 'the cleanup process was ended before it finished').toContain('exit: ')
  expect(processesCarrying(`sleep 300.${tag}`), `a process the row started outlived the cleanup process\n${record()}`).toEqual([])
}

// A run hook that ends the run as a timeout only once `line` is in `trace`: two Git Bash starts take an unbounded time on a loaded host, so no window counts them.
const endOnceTraced = (trace: string, line: string) => (shell: string, args: readonly string[], options: SpawnSyncOptions): SpawnSyncReturns<Buffer> => {
  const child = spawn(shell, args, options)
  let seen = false
  try {
    seen = untilEvent(() => existsSync(trace) && readFileSync(trace, 'utf8').includes(line))
  } finally {
    // Once the line is seen only the shell is ended, as Node's timeout would, so the run's own sweep is what the row proves; otherwise the whole tree goes.
    if (seen) child.kill()
    else killAllIfCommandLine([child.pid ?? 0], (c) => c.includes(args[0] ?? ''), { tree: true })
  }
  const error = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' })
  return { pid: child.pid ?? 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: null, signal: 'SIGTERM', error }
}

describe('the pre-push cleanup process', { timeout: ROW_TIMEOUT_MS }, () => {
  useReaperRows()

  it.skipIf(!bashAvailable)('is ended from outside when the process itself is wedged', () => {
    const status = runWatched(8, ['kill -STOP "$up_pid"'])
    expect(status, 'the wedged cleanup process was never ended from outside').toBe(0)
    expect(record()).toContain('watchdog: ending the cleanup process')
  })

  it.skipIf(!bashAvailable)('ends itself when sleep keeps failing and the timed read returns at once', () => {
    mkdirSync(file('sbin'))
    // POSIX PATH lookup skips a sleep stub without the exec bit; cygpath exists only on Windows.
    const sleep = path.join(file('sbin'), 'sleep')
    writeFileSync(sleep, '#!/usr/bin/env bash\nexit 1\n')
    chmodSync(sleep, 0o755)
    const got = runLib([
      'exec 9<&-',
      'SBIN_DIR="$DRIVER_DIR/sbin"',
      'command -v cygpath >/dev/null 2>&1 && SBIN_DIR="$(cygpath -u "$SBIN_DIR")"',
      'PATH="$SBIN_DIR:$PATH"',
      '( tick; tick; tick; tick; tick; tick; echo survived=yes )',
      'echo status=$?',
    ])
    expect(got.survived, 'six ticks with a failing sleep went on, so the loop would spin').toBeUndefined()
    expect(got.status, 'the process did not end with a failure status').toBe('1')
  })

  // Ruling 388-C(a): the cleanup process run alone, its tick fifo stalled, ends by its turn count and takes its stalled child with it.
  it.skipIf(!bashAvailable)('ends a cleanup process whose tick fifo never returns, by its turn count, and the child it stalled on', () => {
    const stub = writeStalledMkfifo()
    writeFileSync(file('alone.sh'), [
      'if command -v cygpath >/dev/null 2>&1; then STUB_BIN=$(cygpath -u "$STUB_BIN"); fi',
      'PATH="$STUB_BIN:$PATH"',
      'mkdir -p "$DRIVER_DIR/tg-reap.alone" "$DRIVER_DIR/store"',
      `"$BASH" "${slash(REAPER_SCRIPT)}" "$$" "$DRIVER_DIR/tg-reap.alone" "$DRIVER_DIR/store/reaper-last.txt" 0 8 5`,
      'echo "reaper exit $?"',
      '',
    ].join('\n'))
    const out = openSync(file('driver.out'), 'w')
    noteSpawned()
    let r: SpawnSyncReturns<Buffer>
    try {
      r = spawnSyncOwned(GIT_BASH, [slash(file('alone.sh'))], {
        env: { ...process.env, DRIVER_DIR: slash(dir), STUB_BIN: stub, REAP_UP_TURNS: '3' },
        stdio: ['ignore', out, out],
        timeout: SPAWN_TIMEOUT_MS,
        traceDir: dir,
      })
    } finally {
      closeSync(out)
    }
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.error, said).toBeUndefined()
    expect(readFileSync(file('store/reaper-last.txt'), 'utf8')).toContain('watchdog: not up after 3 turns')
    expect(untilGone(num('stalled.winpid')), 'the stalled mkfifo child is still running').toBe(true)
    let left: number[] = []
    untilEvent(() => {
      left = processesCarrying(`300.${tag}`)
      return left.length === 0
    })
    expect(left, `the child the cleanup process stalled on is still running: ${left.join(', ')}`).toEqual([])
  })

  // A start that stalls before its watchdog exists has nothing of its own to end the child it stalled on, so the hook's end of that start must take the child too. Each tick of the hook waits for the stall itself, so no clock orders the row.
  it.skipIf(!bashAvailable).each([
    ['before its first line', 'no step', (stall: string[]) => stall],
    ['in its cd', 'cd', (stall: string[]) => ['cd() {', ...stall, '}']],
  ])('names the step and ends the child of a cleanup process that stalls %s, on both starts', (_where, step, wrap) => {
    writeFileSync(file('stall.sh'), ['case "$0" in *prepush-reaper.sh)', ...wrap([`  sleep 300.${tag} &`, '  echo stalled >>"$DRIVER_DIR/stalls"', '  : >"$REAP_DIR_OF.stalled"', '  wait']), '  ;;', 'esac', ''].join('\n').replace('$REAP_DIR_OF', step === 'cd' ? '$DIR' : '$2'))
    writeFileSync(file('start.sh'), ['PIDS=()', 'FAILED_STORE="$DRIVER_DIR/store/last-failed.json"', `source "${slash(CAP_SCRIPT)}"`, 'cap_tick() { until [[ -e "$REAP_DIR.stalled" ]]; do sleep 0.05; done; }', `export BASH_ENV="${slash(file('stall.sh'))}"`, 'cap_reaper_start', ''].join('\n'))
    const out = openSync(file('driver.out'), 'w')
    noteSpawned()
    let r: SpawnSyncReturns<Buffer>
    try {
      // Untagged: the owner sweep of a tagged run would end a leaked child and hide it; the row's afterEach ends it by its sleep tag instead.
      r = spawnSyncOwned(GIT_BASH, [slash(file('start.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), TMPDIR: slash(dir), PREPUSH_FULL: '1', CAP_UP_TURNS: '1' }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir, untagged: true })
    } finally {
      closeSync(out)
    }
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.status, said).toBe(1)
    expect(readFileSync(file('stalls'), 'utf8').trim().split('\n'), said).toHaveLength(2)
    expect(said.split(`(last step: ${step})`), said).toHaveLength(3)
    let left: number[] = []
    untilEvent(() => {
      left = processesCarrying(`300.${tag}`)
      return left.length === 0
    })
    expect(left, `a child of a stalled start is still running: ${left.join(', ')}\n${said}`).toEqual([])
  })

  // A cleanup process that exited early can have its pid handed to a stranger while the entry is still pending, so only a process proven ours may be walked. The stranger here is no child of the driver, and the pending entry is HAND-DERIVED from cap_record_start's line format.
  it.skipIf(!bashAvailable)('ends nothing under a stranger that holds the recorded cleanup pid, and says so', () => {
    writeFileSync(
      file('stranger.sh'),
      [
        'D="$DRIVER_DIR"; PIDS=(); FAILED_STORE="$D/store/last-failed.json"',
        `source "${slash(CAP_SCRIPT)}"`,
        `( ( sleep 300.${tag} & echo $! >"$D/child.pid"; wait ) & echo $! >"$D/stranger.pid"; wait ) &`,
        'until [[ -s "$D/child.pid" && -s "$D/stranger.pid" ]]; do sleep 0.05; done',
        'REAP_DIR="$D"; REAP_PID=$(<"$D/stranger.pid"); REAP_BORN=$SECONDS',
        'printf "%s pending %s\\n" "$REAP_PID" "$SECONDS" >"$D/starts"',
        // A kill is delivered after it returns, so the row reads what was signalled, not who is still alive.
        'kill() { [[ "$1" == -0 ]] || printf "%s " "$*" >>"$D/signals"; builtin kill "$@"; }',
        'cap_reaper_end',
        'unset -f kill; echo "signals=[$(cat "$D/signals" 2>/dev/null)]"',
        'for n in stranger child; do if kill -0 "$(<"$D/$n.pid")" 2>/dev/null; then echo "$n=alive"; else echo "$n=gone"; fi; done',
        'kill -KILL "$(<"$D/child.pid")" "$REAP_PID" 2>/dev/null || true',
        '',
      ].join('\n'),
    )
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('stranger.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), TMPDIR: slash(dir) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.status, said).toBe(0)
    expect(said).toContain('signals=[]')
    expect(said).toContain('stranger=alive')
    expect(said).toContain('child=alive')
    expect(said).toContain('so nothing under it is ended')
  })

  // The walk reads the process table once, whatever the depth. The table is HAND-DERIVED in the `ps -A -o pid= -o stat= -o ppid= -o lstart=` column order; the stub logs one line per call.
  it.skipIf(!bashAvailable)('lists a whole tree from one process-table read where there is no /proc', () => {
    writeFileSync(file('ps'), ['#!/usr/bin/env bash', 'echo call >>"$DRIVER_DIR/ps.calls"', 'echo "  100 S 1 Thu Dec 31 10:00:00 2026"', 'echo "  101 S 100 Thu Dec 31 10:00:01 2026"', 'echo "  200 S 1 Thu Dec 31 10:00:02 2026"', 'echo "  102 S 101 Thu Dec 31 10:00:03 2026"', 'echo "  103 S 102 Thu Dec 31 10:00:04 2026"', ''].join('\n'), { mode: 0o755 })
    writeFileSync(file('tree.sh'), [`source "${slash(CAP_SCRIPT)}"`, 'REAP_KIDS=()', 'cap_reaper_tree 100', 'printf "%s\\n" "${REAP_KIDS[@]}"', ''].join('\n'))
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('tree.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), PROC_ROOT: slash(file('no-proc')), PS_BIN: slash(file('ps')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.status, said).toBe(0)
    expect(said.trim().split('\n'), said).toEqual(['101 Thu Dec 31 10:00:01 2026', '102 Thu Dec 31 10:00:03 2026', '103 Thu Dec 31 10:00:04 2026'])
    expect(readFileSync(file('ps.calls'), 'utf8').trim().split('\n'), said).toHaveLength(1)
  })

  // The walk ends on a table that repeats a pid, and never lists the hook's own. HAND-DERIVED rows in the same column order: 101 is its own parent and closes a 101-102-101 cycle, 100-101 closes another, and the script's pid sits under the root with a child of its own.
  it.skipIf(!bashAvailable)('lists each process once on a table with a self entry and a cycle, and never the hook itself', () => {
    const line = (pid: string, parent: string, sec: string): string => `echo "  ${pid} S ${parent} Thu Dec 31 10:00:${sec} 2026"`
    const me = '$(<"$DRIVER_DIR/self")'
    writeFileSync(file('ps'), ['#!/usr/bin/env bash', line('100', '101', '00'), line('101', '100', '01'), line('101', '101', '01'), line('102', '101', '03'), line('101', '102', '01'), line(me, '100', '05'), line('104', me, '06'), ''].join('\n'), { mode: 0o755 })
    writeFileSync(file('tree.sh'), ['echo "$$" >"$DRIVER_DIR/self"', `source "${slash(CAP_SCRIPT)}"`, 'REAP_KIDS=()', 'cap_reaper_tree 100', 'printf "%s\\n" "${REAP_KIDS[@]}"', ''].join('\n'))
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('tree.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), PROC_ROOT: slash(file('no-proc')), PS_BIN: slash(file('ps')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.status, said.slice(0, 2000)).toBe(0)
    expect(said.trim().split('\n'), said).toEqual(['101 Thu Dec 31 10:00:01 2026', '102 Thu Dec 31 10:00:03 2026'])
  })

  // A push whose cleanup process comes up never walks the process table.
  it.skipIf(!bashAvailable)('reads no process table when the cleanup process comes up', () => {
    writeFileSync(file('count.sh'), ['case "$0" in *driver.sh)', `  trap 'if declare -F cap_reaper_tree >/dev/null; then trap - DEBUG; cap_reaper_tree() { : >"$DRIVER_DIR/walked"; }; : >"$DRIVER_DIR/hooked"; fi' DEBUG`, '  ;;', 'esac', ''].join('\n'))
    runDriver([], { BASH_ENV: slash(file('count.sh')) })
    expect(existsSync(file('hooked')), 'the walk was never wrapped, so the row proves nothing').toBe(true)
    expect(existsSync(file('walked')), 'the healthy run walked the process table').toBe(false)
  })

  // Ruling 388-C(b): the first start stalls, the cap ends it and starts exactly one more without the fifo; a leg registered after that is still ended.
  it.skipIf(!bashAvailable)('starts the cleanup process once more without its tick fifo when the first start stalls, and still ends a registered leg', () => {
    runDriver([], { STUB_BIN: writeStalledMkfifo(), REAP_UP_TURNS: '3' })
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said).toContain('starting it once more without its tick fifo')
    expect(said).not.toContain('was not up')
    const record = (): string => readFileSync(file('store/reaper-last.txt'), 'utf8')
    expect(record(), 'the retried cleanup process never came up').toContain('reaper: pid=')
    // Waits on the cleanup process's own exit line, written after it has ended its legs.
    untilEvent(() => record().includes('exit: '))
    expect(record(), 'the retried cleanup process did not exit').toContain('exit: ')
    expect(untilGone(num('sleep.winpid')), 'the registered leg was not ended').toBe(true)
    expect(untilGone(num('stalled.winpid')), 'the stalled mkfifo child of the first start is still running').toBe(true)
  })

  // The first start stalls and so does the watchdog that should end it: the first process the watchdog starts to walk its tree never returns, so that cleanup process stays stopped, alive and never up. The hook gives the first start its own part of the budget, so the second one still has time. The stall is held by hand: HAND-DERIVED stub, only a read of /proc/<pid>/stat hangs. macOS has no /proc, so that stub never runs there and only the mkfifo stall is proved.
  it.skipIf(!bashAvailable)('starts the second cleanup process before the hard stop when the first start and its own watchdog both stall', () => {
    const stub = writeStalledMkfifo()
    const cat = path.join(file('stalled-mkfifo'), 'cat')
    writeFileSync(cat, ['#!/usr/bin/env bash', `case "$*" in /proc/*/stat) exec sleep 300.${tag} ;; esac`, 'if [[ -x /usr/bin/cat ]]; then exec /usr/bin/cat "$@"; fi', 'exec /bin/cat "$@"', ''].join('\n'))
    chmodSync(cat, 0o755)
    runDriver([], { STUB_BIN: stub, REAP_UP_TURNS: '3', CAP_FIRST_START_S: '10', PREPUSH_HARD_STOP_S: '180' })
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the first start did not stall, so the row proves nothing').toContain('starting it once more without its tick fifo')
    expect(said).not.toContain('was not up')
    expect(record(), 'the second cleanup process never came up').toContain('reaper: pid=')
    untilEvent(() => record().includes('exit: '))
    expect(record(), 'the second cleanup process did not exit').toContain('exit: ')
    expect(untilGone(num('sleep.winpid')), 'the registered leg was not ended').toBe(true)
  })

  // Ruling 388-C(c): a healthy start is neither retried nor ended by the watchdog. No REAP_UP_TURNS here: the shipped turn bound is the one under test.
  it.skipIf(!bashAvailable)('does not retry a healthy start, and the watchdog ends nothing', () => {
    runDriver([])
    expect(readFileSync(file('driver.out'), 'utf8')).not.toContain('starting it once more')
    const record = readFileSync(file('store/reaper-last.txt'), 'utf8')
    expect(record.split('\n').filter((l) => l.startsWith('reaper: pid=')), record).toHaveLength(1)
    expect(record, record).not.toContain('watchdog: ')
  })

  // Ruling 388-T1f: the first start stalls on purpose on every run (its tick fifo never returns), so the cap ends it and starts once more without the fifo. The retried cleanup process must name what it leaves running as a first start does: the shadowed sleep is ended by no kill, so the record carries `left running: <pid>`.
  it.skipIf(!bashAvailable)('names a process the retried cleanup process cannot end as left running, after a stalled first start', () => {
    const stub = writeStalledMkfifo()
    const taskkill = path.join(file('stalled-mkfifo'), 'taskkill')
    writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(taskkill, 0o755)
    const shadow = file('kill-shadow.sh')
    writeFileSync(
      shadow,
      ['kill() {', '  local a m=""', '  if [[ -r "$DRIVER_DIR/sleep.pid" ]]; then read -r m <"$DRIVER_DIR/sleep.pid" || true; fi', '  for a in "$@"; do', '    if [[ -n "$m" && "$a" == "$m" && "$*" == *-KILL* ]]; then return 0; fi', '  done', '  builtin kill "$@"', '}', ''].join('\n'),
    )
    runDriver([], { BASH_ENV: slash(shadow), STUB_BIN: stub, REAP_UP_TURNS: '3' }, REAP_GRACE_S)
    expect(readFileSync(file('driver.out'), 'utf8'), 'the first start did not stall, so the retry did not run').toContain('starting it once more without its tick fifo')
    // Waits on the cleanup process itself by the Windows pid its record names: finish writes "exit" before its "left running" lines.
    const reaper = reaperRecordPid(record()) ?? 0
    expect(reaper > 1, `the retried cleanup process named no Windows pid\n${record()}`).toBe(true)
    expect(untilGone(reaper), 'the retried cleanup process did not exit').toBe(true)
    expect(record(), 'the retried cleanup process did not exit').toContain('exit: ')
    expect(record(), 'the retried cleanup process named nothing it leaves running').toContain(`left running: ${num('sleep.pid')}`)
    expect(alive(num('sleep.winpid')), 'the shadowed sleep was ended after all, so the row proves nothing').toBe(true)
  })

  // A bounded step that has exited ends its wait at once, even when the system has reused its pid. Stubs: kill -0 answers for the exited child and proc_id reads it as a live process with a fixed start time, so only the child's own exit can end the wait; the tick stub ends the driver with its trace after 40 turns, so a hang names its place.
  const runWithReusedPid = (steps: string[]): { status: number | null; said: string } => {
    writeFileSync(
      file('bounded-reuse.sh'),
      [
        'export D="$DRIVER_DIR"',
        'ROOT_DIR="$DRIVER_ROOT"',
        'LOG_DIR="$D/log"',
        'FAILED_STORE="$D/store/last-failed.json"',
        'PIDS=()',
        'HARD_FLAG=""',
        `source "${slash(CAP_SCRIPT)}"`,
        `eval "$(declare -f proc_id | sed 's/^proc_id ()/proc_id_real ()/')"`,
        'proc_id() { if [[ -n "${PIDS[*]:-}" && "$1" == "${PIDS[${#PIDS[@]}-1]}" ]]; then ST=S; PP=1; SS=reused-start; return 0; fi; proc_id_real "$1"; }',
        'kill() { if [[ "$1" == -0 && -n "${PIDS[*]:-}" && "$2" == "${PIDS[${#PIDS[@]}-1]}" ]]; then return 0; fi; builtin kill "$@"; }',
        'TICKS=0',
        'cap_tick() { TICKS=$((TICKS + 1)); if (( TICKS > 40 )); then echo "trace: TICKS=$TICKS PIDS=${PIDS[*]} REAP_DIR=$REAP_DIR"; echo "trace: starts:"; cat "$REAP_DIR/starts"; echo "trace: still waiting after 40 turns for a step that had exited"; exit 9; fi; cap_tick_open; read -r -t 1 -u 9 _ || true; }',
        ...steps,
        'echo "returned: ticks=$TICKS"',
        'cap_reaper_end',
        '',
      ].join('\n'),
    )
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('bounded-reuse.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    return { status: r.status, said: readFileSync(file('driver.out'), 'utf8') }
  }
  it.skipIf(!bashAvailable)('ends a bounded step at its own exit when its pid still answers after it has exited', () => {
    const { status, said } = runWithReusedPid(['cap_bounded echo first'])
    expect(said, 'the wait ran on to its 40-turn stop, so the reused pid held it').not.toContain('trace:')
    expect(status, said).toBe(0)
    expect(said).toContain('returned: ticks=')
  })

  // The hook's last step on a passing push removes the log directory: the step's own exit must end the wait even though that directory is gone, or the hook hangs after its last line.
  it.skipIf(!bashAvailable)('ends the step that removes the log directory at its own exit when its pid still answers', () => {
    const { status, said } = runWithReusedPid(['cap_bounded rm -rf -- "$LOG_DIR"'])
    expect(said, 'the wait ran on to its 40-turn stop: the step removed the marker that ends it').not.toContain('trace:')
    expect(status, said).toBe(0)
    expect(existsSync(file('log')), 'the step did not remove the log directory, so the row proves nothing').toBe(false)
  })

  // The exit trap of a passing push runs its steps after the log directory is gone: they must still run, and their output must still be shown.
  it.skipIf(!bashAvailable)('runs a bounded step after the log directory is gone', () => {
    runDriver(['cap_bounded rm -rf -- "$LOG_DIR"', 'cap_bounded echo after-the-log-directory'])
    expect(readFileSync(file('driver.out'), 'utf8'), 'the step never ran: its output had no directory to go to').toContain('after-the-log-directory')
  })

  // With the flag's directory gone the hard stop has no way to say so, so the wait reads the clock too. The tick stays a real one and is counted: a wait the clock does not end is released at turn 20 and named.
  it.skipIf(!bashAvailable)('ends a bounded step by the clock when the hard stop flag cannot be written', () => {
    runDriver([
      'HARD_STOP_S=0',
      'HARD_FLAG="$D/no-such-directory/flag"',
      'TICKS=0',
      'cap_tick() { TICKS=$((TICKS + 1)); if (( TICKS == 20 )); then echo "held: 20 turns past the stop"; : >"$D/late-flag"; HARD_FLAG="$D/late-flag"; fi; cap_tick_open; read -r -t 1 -u 9 _ || true; }',
      `cap_run_stoppable "$D" "$D/clock.out" sleep 300.${tag}`,
      'echo "clock: rc=$?"',
      // Where the flag can be written, the clock writes it, so the hook fails the push as after any stop.
      'HARD_FLAG="$D/clock-flag"',
      'TICKS=0',
      `cap_run_stoppable "$D" "$D/clock.out" sleep 300.${tag}`,
      'if [[ -s "$D/clock-flag" ]]; then echo "flag: written"; else echo "flag: none"; fi',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the wait ran on past the hard stop').not.toContain('held:')
    expect(said).toContain('clock: rc=125')
    expect(said, 'the stop left no flag, so a push whose tests never ran could pass').toContain('flag: written')
    expectStepsEnded()
    expect(/^hook last at: \d+s (.*)$/m.exec(record())?.[1], `the record does not name what the hook last waited on\n${record()}`).toBe(`step: sleep 300.${tag}`)
  })

  it.skipIf(!bashAvailable)('a tick whose fifo cannot be made sleeps its second instead of spinning', () => {
    expect(runTicks(true, 5), 'five ticks with no fifo did not each wait a second, so the loop would spin until the hard stop').toBe(5)
  })

  it.skipIf(!bashAvailable)('a tick whose fifo opens waits on the fifo and does not sleep', () => {
    expect(runTicks(false, 2), 'a timed-out tick also slept, so each normal second is doubled').toBe(0)
  })

  // A second call with the same out file must not take the first call's end marker as its own exit: the hard stop still ends its long step.
  it.skipIf(!bashAvailable)('a second bounded call with one out file is still ended by the hard stop', () => {
    runDriver([
      'cap_run_stoppable "$D" "$D/second.out" true',
      'HARD_FLAG="$D/hard"',
      'TICKS=0',
      // The count is taken when the stop is raised: after it the kill's own poll ticks through this override with no sleep, so a total would depend on how long that poll ran.
      'cap_tick() { TICKS=$((TICKS + 1)); if (( TICKS == 3 )); then STOP_AT=$TICKS; : >"$HARD_FLAG"; fi; }',
      `cap_run_stoppable "$D" "$D/second.out" sleep 300.${tag}`,
      'echo "second: rc=$? stopped_at=$STOP_AT"',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the second step ran to its own end, so the first call\'s end marker ended the wait').toContain('second: rc=125 stopped_at=3')
    expectStepsEnded()
  })

  // The hard stop ends a live step whose start time cannot be read, since this shell still holds its job.
  it.skipIf(!bashAvailable)('returns the hard stop for a live step whose start time cannot be read', () => {
    writeFileSync(file('step.sh'), ['echo "$$" >"$D/step.pid"', `exec sleep 300.${tag}`, ''].join('\n'))
    runDriver([
      // Stands for a host whose /proc gives the step no start time; the cleanup process reads its own.
      'proc_id() { ST=R; PP=1; SS=""; }',
      'CAP_SETTLE_S=0',
      'HARD_FLAG="$D/hard"',
      'cap_tick() { TICKS=$((TICKS + 1)); if (( TICKS == 3 )); then : >"$HARD_FLAG"; fi; }',
      // Without the fix nothing ends the wait; this watch kills the step after 5 s and the status below fails.
      'mkfifo "$D/never"; exec 7<>"$D/never"',
      '( read -r -t 5 _ <&7 || true; kill -KILL "$(<"$D/step.pid")" 2>/dev/null || true ) &',
      'WATCH=$!',
      'cap_run_stoppable "$D" "$D/stop.out" "$BASH" "$D/step.sh"',
      'echo "stop: rc=$?"',
      'kill "$WATCH" 2>/dev/null || true',
    ])
    expect(readFileSync(file('driver.out'), 'utf8'), 'the hard stop did not return 125 for a step whose start time could not be read').toContain('stop: rc=125')
  })

  // A reused pid is not this shell's job, so it cannot hold the wait: only a job this shell holds counts.
  it.skipIf(!bashAvailable)('counts only jobs this shell holds as its steps', () => {
    runDriver([
      `sleep 300.${tag} </dev/null >/dev/null 2>&1 &`,
      'MINE=$!',
      'if cap_owned_is "$MINE"; then echo "mine: owned"; else echo "mine: not owned"; fi',
      `OTHER=$("$BASH" -c 'sleep 300.${tag} </dev/null >/dev/null 2>&1 & echo $!')`,
      'if cap_owned_is "$OTHER"; then echo "other: owned"; else echo "other: not owned"; fi',
      'kill -KILL "$MINE" "$OTHER" 2>/dev/null || true',
      // The jobs stand-in is a shell with no running job, then one whose listing holds a word.
      '( jobs() { :; }; if cap_job_is ""; then echo "empty: a job"; else echo "empty: no job"; fi )',
      '( jobs() { echo word; }; if cap_job_is word; then echo "word: a job"; else echo "word: no job"; fi )',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'an empty pid was counted as a job').toContain('empty: no job')
    expect(said, 'a pid that is not a number was counted as a job').toContain('word: no job')
    expect(said, 'a job this shell holds was not counted as its own step').toContain('mine: owned')
    expect(said, 'a live process this shell did not start was counted as its own step').toContain('other: not owned')
    expectStepsEnded()
  })

  // cap_job_is accepts a real background job this shell holds while it runs, then rejects it once reaped.
  it.skipIf(!bashAvailable)('cap_job_is accepts a real running job of this shell and rejects it after wait', () => {
    runDriver([
      `sleep 300.${tag} </dev/null >/dev/null 2>&1 &`,
      'JOB=$!',
      'if cap_job_is "$JOB"; then echo "running: job"; else echo "running: no job"; fi',
      'kill -KILL "$JOB" 2>/dev/null || true',
      'wait "$JOB" 2>/dev/null || true',
      'if cap_job_is "$JOB"; then echo "reaped: job"; else echo "reaped: no job"; fi',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'a running job this shell holds was not accepted by cap_job_is').toContain('running: job')
    expect(said, 'a reaped job was still accepted by cap_job_is').toContain('reaped: no job')
  })

  // A stale end marker left by an earlier step must not end this step's wait: the hard stop still ends it.
  it.skipIf(!bashAvailable)('a stale end marker left by an earlier step does not end the wait', () => {
    writeFileSync(file('step.sh'), ['echo "$$" >"$D/step.pid"', `exec sleep 300.${tag}`, ''].join('\n'))
    runDriver([
      'cap_reaper_start',
      // The marker the next step would write already exists: the wait must not take it for the end of this step.
      ': >"$REAP_DIR/end.$((CAP_STEP_N + 1))"',
      'HARD_FLAG="$D/hard"; : >"$HARD_FLAG"',
      // Without the fix nothing ends the wait; this watch kills the step after 5 s, so the status fails.
      'mkfifo "$D/never"; exec 7<>"$D/never"',
      '( read -r -t 5 _ <&7 || true; kill -KILL "$(<"$D/step.pid")" 2>/dev/null || true ) &',
      'WATCH=$!',
      'cap_run_stoppable "$D" "$D/stale.out" "$BASH" "$D/step.sh"',
      'echo "stale: rc=$?"',
      'kill "$WATCH" 2>/dev/null || true',
    ])
    expect(readFileSync(file('driver.out'), 'utf8'), 'a stale end marker ended the wait before the hard stop').toContain('stale: rc=125')
  })

  // A step whose subshell is ended by a signal before it writes its end marker still ends the wait, with the status of the signal.
  it.skipIf(!bashAvailable)('a step killed before it writes its end marker ends the wait', () => {
    runDriver([
      'HARD_FLAG="$D/hard-unused"',
      'TICKS=0',
      'cap_tick() { TICKS=$((TICKS + 1)); kill -KILL "${PIDS[${#PIDS[@]}-1]}" 2>/dev/null || true; }',
      `cap_run_stoppable "$D" "$D/signalled.out" sleep 300.${tag}`,
      'echo "signalled: rc=$? ticks=$TICKS"',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the wait did not end after the step was killed').toContain('signalled: rc=137')
    expectStepsEnded()
  })

  // The same death with the order held by hand: the cleanup process is stopped before the step starts and continued only once the step's shell is dead, so it never sees the command under its parent, and only the command's own registration names it.
  it.skipIf(!bashAvailable)('ends the command of a step whose shell was killed before the cleanup process saw it', () => {
    writeFileSync(file('step.sh'), ['echo "$$" >"$D/step.pid"', `exec sleep 300.${tag}`, ''].join('\n'))
    runDriver([
      'kill -STOP "$REAP_PID"',
      // Resumes the cleanup process when the driver exits, so a failure in the driver cannot leave it stopped.
      'trap \'kill -CONT "$REAP_PID" 2>/dev/null\' EXIT',
      // /proc where it exists, else ps (macOS); read right after the stop, polled by count until it reads T.
      'reaper_state() { local l=""; if [[ -r "/proc/$REAP_PID/stat" ]] && read -r l <"/proc/$REAP_PID/stat"; then l=${l##*) }; l=${l%% *}; else l=$(ps -o state= -p "$REAP_PID" 2>/dev/null); l=${l//[[:space:]]/}; l=${l:0:1}; fi; echo "$l"; }',
      'st=$(reaper_state); n=0; while [[ -n "$st" && "$st" != T ]] && (( n < 200 )); do sleep 0.05; n=$((n + 1)); st=$(reaper_state); done; echo "held: reaper state ${st:-unreadable}"',
      'HARD_FLAG="$D/hard-unused"',
      // Bounded by count: 200 polls of 0.05 s, then the step is killed and the row names the missing pid.
      'cap_tick() { n=0; until [[ -s "$D/step.pid" ]] || (( n >= 200 )); do sleep 0.05; n=$((n + 1)); done; if [[ ! -s "$D/step.pid" ]]; then echo "held: step.pid never appeared"; fi; kill -KILL "${PIDS[${#PIDS[@]}-1]}" 2>/dev/null || true; }',
      'cap_run_stoppable "$D" "$D/held.out" "$BASH" "$D/step.sh"',
      'echo "held: rc=$?"; if kill -0 "$(<"$D/step.pid")" 2>/dev/null; then echo "held: command alive"; fi',
      // The command's own pid, not a shell around it: a wrapper killed the same way would leave the command unregistered again.
      'while read -r p _; do if [[ "$p" == "$(<"$D/step.pid")" ]]; then echo "held: command registered"; fi; done <"$REAP_DIR/pids"; kill -CONT "$REAP_PID"',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the step never wrote its pid, so the row did not run the step it names').not.toContain('held: step.pid never appeared')
    expect(said, 'the wait did not end after the step was killed').toContain('held: rc=137')
    expect(said, 'the cleanup process was not stopped before the step started, so the order this row holds did not happen').toContain('held: reaper state T')
    expect(said, 'the command was gone before the cleanup process ran again, so the row proves nothing').toContain('held: command alive')
    expectStepsEnded()
    expect(said, 'the process registered for the step is not the one its command runs in').toContain('held: command registered')
    expect(record(), 'the cleanup process did not end the command itself').toContain(`ended: ${num('step.pid')}`)
  })

  // Each bounded call replays its own output file: a shared file let a call that ran nothing replay the previous call's output.
  it.skipIf(!bashAvailable)('gives every bounded call its own output file', () => {
    writeFileSync(
      file('bounded.sh'),
      [
        'D="$DRIVER_DIR"',
        'ROOT_DIR="$DRIVER_ROOT"',
        'LOG_DIR="$D/log"',
        'FAILED_STORE="$D/store/last-failed.json"',
        'PIDS=()',
        'HARD_FLAG=""',
        `source "${slash(CAP_SCRIPT)}"`,
        'cap_bounded echo first',
        'cap_bounded true',
        'w=$REAP_PID; if [[ -r "/proc/$REAP_PID/winpid" ]]; then read -r w <"/proc/$REAP_PID/winpid"; fi',
        'echo "$w" >"$D/reaper.winpid"',
        '',
      ].join('\n'),
    )
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('bounded.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    const said = readFileSync(file('driver.out'), 'utf8')
    if (existsSync(file('reaper.winpid'))) tracked.push({ pid: num('reaper.winpid'), ours: /prepush-reaper/ })
    expect(r.status, said).toBe(0)
    expect(said.split('\n').filter((l) => l === 'first')).toHaveLength(1)
    const logs = readdirSync(file('log')).filter((n) => n.startsWith('bounded.'))
    expect(logs.sort()).toEqual(['bounded.1.out', 'bounded.2.out'])
    expect(readFileSync(file('log/bounded.1.out'), 'utf8')).toBe('first\n')
    expect(readFileSync(file('log/bounded.2.out'), 'utf8')).toBe('')
    expect(untilGone(num('reaper.winpid')), 'the cleanup process is still running').toBe(true)
  })

  // A timed-out run ends every process it started, not only the shell it spawned: the second bash runs a script of its own, so a leftover is named by that script's path.
  it.skipIf(!bashAvailable)('ends a second bash that a timed-out run left alive', () => {
    writeFileSync(file('second.sh'), [`echo "second: started" >>"${slash(file('second.trace'))}"`, `sleep 300.${tag}`, ''].join('\n'))
    writeFileSync(file('hang.sh'), [`bash "${slash(file('second.sh'))}"`, ''].join('\n'))
    const needle = slash(file('second.sh'))
    let failure: string
    try {
      spawnSyncOwned(GIT_BASH, [slash(file('hang.sh'))], { stdio: 'ignore', traceDir: dir, run: endOnceTraced(file('second.trace'), 'second: started') })
      failure = 'the run did not time out'
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err)
    }
    // One listing serves the assertion and the kill; the kill re-checks each pid before signalling.
    const left = processesCarrying(needle)
    try {
      expect(failure, 'the timed-out run did not name its surviving script').toMatch(/second\.sh/)
      expect(failure, 'the timed-out run did not carry a line of its trace file').toMatch(/second: started/)
      expect(left, 'the second bash outlived the timed-out run').toEqual([])
    } finally {
      killAllIfCommandLine(left, (c) => c.includes(needle), { tree: true })
    }
  })

  // With returnOnTimeout the timed-out run comes back as a result, not a throw, and only once the grandchild it started is ended. The grandchild's trace line proves it started, so a pass cannot come from a run that never spawned it.
  it.skipIf(!bashAvailable)('returns a timed-out result with its grandchild ended when returnOnTimeout is set', () => {
    writeFileSync(file('grand.sh'), [`echo "grand: started" >>"${slash(file('grand.trace'))}"`, `sleep 300.${tag}`, ''].join('\n'))
    writeFileSync(file('parent.sh'), [`bash "${slash(file('grand.sh'))}"`, ''].join('\n'))
    const needle = slash(file('grand.sh'))
    let left: number[] | undefined
    try {
      const r = spawnSyncOwned(GIT_BASH, [slash(file('parent.sh'))], { stdio: 'ignore', traceDir: dir, returnOnTimeout: true, run: endOnceTraced(file('grand.trace'), 'grand: started') })
      expect((r.error as NodeJS.ErrnoException | undefined)?.code, 'the timed-out run did not return its ETIMEDOUT result').toBe('ETIMEDOUT')
      expect(readFileSync(file('grand.trace'), 'utf8'), 'the grandchild never started, so the row proves nothing').toMatch(/grand: started/)
      // One listing serves the assertion and the kill; the kill re-checks each pid before signalling.
      left = processesCarrying(needle)
      expect(left, 'the grandchild outlived the timed-out run').toEqual([])
    } finally {
      killAllIfCommandLine(left ?? processesCarrying(needle), (c) => c.includes(needle), { tree: true })
    }
  })

  // A signal death is returned only when the caller named that signal: the test that ends its own shell with SIGTERM on purpose gets the result back, and any other signal still throws with the process table. Windows has no signal in a spawn result, so this is POSIX only.
  it.skipIf(process.platform === 'win32' || !bashAvailable)('returns a signal death the caller named, and still throws for any other signal', () => {
    const named = spawnSyncOwned('bash', ['-c', 'kill -TERM $$'], { stdio: 'ignore', timeout: 15_000, traceDir: dir, expectSignal: 'SIGTERM' })
    expect(named.signal, 'the named signal did not come back as the result').toBe('SIGTERM')
    let thrown: string | null = null
    try {
      spawnSyncOwned('bash', ['-c', 'kill -TERM $$'], { stdio: 'ignore', timeout: 15_000, traceDir: dir, expectSignal: 'SIGKILL' })
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err)
    }
    expect(thrown, 'a SIGTERM the caller did not name was returned instead of thrown').not.toBeNull()
    expect(thrown ?? '', 'the thrown error does not say what ended the run').toMatch(/killed by signal SIGTERM/)
  })

  it.skipIf(!bashAvailable)('takes no process listing for a run that ends normally', () => {
    const before = ownedListingCount()
    const r = spawnSyncOwned(GIT_BASH, ['-c', 'echo ended'], { encoding: 'utf8', timeout: 15_000, traceDir: dir })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('ended')
    expect(ownedListingCount(), 'a normal run took a process listing').toBe(before)
  })
})

// Ruling 47: with neither /proc nor ps no process identity can be proven, so the reaper refuses to start rather than signal an unidentified pid.
describe('the reaper refuses to start without a process identity source', () => {
  it('names /proc and ps on stderr and exits non-zero when both are unavailable', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'reaper-no-identity-'))
    try {
      const reapDir = path.join(dir, 'reap')
      mkdirSync(reapDir)
      // Both identity sources point at paths that do not exist; PATH is left alone, since Git Bash cannot load its runtime without it.
      const env: NodeJS.ProcessEnv = { ...process.env, PROC_ROOT: slash(path.join(dir, 'no-proc')), PS_BIN: slash(path.join(dir, 'no-ps')) }
      const args = [slash(REAPER_SCRIPT), '1', slash(reapDir), slash(path.join(dir, 'record.txt')), '0', '30', '5']
      const r = spawnSyncOwned(GIT_BASH, args, { env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
      expect(r.status, `the reaper started without an identity source: ${r.stderr}`).not.toBe(0)
      expect(r.stderr).toMatch(/\/proc/)
      expect(r.stderr).toMatch(/\bps\b/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A Windows pid comes back only while the start time it was bound to still holds: a mismatch returns none, so nothing is signaled.
describe('winpid_checked', () => {
  it('returns no winpid and a non-zero status when the start time does not match', () => {
    const script = 'source "$1"; winpid_checked "$$" "not-this-start"; echo "rc=$? W=[$W]"'
    const r = spawnSyncOwned(GIT_BASH, ['-c', script, 'winpid-check', slash(PROC_SCRIPT)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
    expect(r.stdout.trim()).toBe('rc=1 W=[]')
  })

  it('returns no winpid when the pid identity changes between the read and the re-check', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'winpid-reread-'))
    try {
      const count = path.join(dir, 'identity-reads')
      const env: NodeJS.ProcessEnv = { ...process.env, PS_BIN: 'ps', PROC_ROOT: slash(path.join(dir, 'no-proc')), COUNT: slash(count) }
      // The first identity read reports one start time and every later read reports another, so the identity changes between the winpid read and the re-check.
      const script = 'ps() { local n; n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$COUNT"; if (( n == 1 )); then echo "S 1 Mon Jan 1 00:00:00 2024"; else echo "S 1 Mon Jan 1 00:00:01 2024"; fi; }; source "$1"; winpid_checked "$$"; echo "rc=$? W=[$W]"'
      const r = spawnSyncOwned(GIT_BASH, ['-c', script, 'winpid-reread', slash(PROC_SCRIPT)], { env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
      expect(r.stdout.trim(), 'a pid whose identity changed under the read was returned').toBe('rc=1 W=[]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

useReaperCanary()
