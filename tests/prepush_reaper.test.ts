/** The pre-push cleanup process (.lefthook-scripts/prepush-reaper.sh), run for real from a small driver that sources prepush-cap.sh, registers a leg and exits as the hook does: the leg and its tree must be ended within REAP_GRACE_S of the hook's exit even where taskkill leaves a child or hangs, a process it cannot end must be named in the record, and the cleanup process itself must be gone. */
import { type SpawnSyncReturns, spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HARD_STOP_DEFAULT_S } from '../scripts/prepush-budget.mjs'
import { queryProcessCommandLine } from '../src/resident_process.js'
import { endRowProcesses, killAllIfCommandLine, killIfCommandLine } from './helpers/kill_if_command_line.js'
import { pause, processLinesCarrying, processesCarrying } from './helpers/process_listing.js'
import { ownedListingCount, spawnSyncOwned } from './helpers/spawn_owned.js'
import { reaperRecordPid } from './helpers/reaper_record.js'

const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const CAP_SCRIPT = fileURLToPath(new URL('../.lefthook-scripts/prepush-cap.sh', import.meta.url))
const REAPER_SCRIPT = fileURLToPath(new URL('../.lefthook-scripts/prepush-reaper.sh', import.meta.url))
const PROC_SCRIPT = fileURLToPath(new URL('../.lefthook-scripts/prepush-proc.sh', import.meta.url))
const REPO = fileURLToPath(new URL('..', import.meta.url))
const slash = (p: string): string => p.replace(/\\/g, '/')
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
// Bound on the driver: it starts the cleanup process (5 one-second ticks at most), waits up to 30 s for its leg and up to 60 s more for a record line, and every fork costs seconds on a loaded host.
const SPAWN_TIMEOUT_MS = 240_000
// The grace the script ships, read from it so a change to the constant cannot pass unnoticed; the test below pins it.
const SHIPPED_REAP_GRACE_S = ((): number => {
  const n = Number(/^REAP_GRACE_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('REAP_GRACE_S=<seconds> was not found in prepush-cap.sh')
  return n
})()
// The grace every driver run uses unless a row names its own: 8 s rather than the shipped 30 s, and not less, since the kill window is 5 s. Every bound in this file reads this one value.
const REAP_GRACE_S = 8
it('the script ships a 30 s cleanup grace', () => {
  expect(SHIPPED_REAP_GRACE_S).toBe(30)
})
// The cleanup process's own exit lies this far past the last leg it ends: its confirm ticks and the removal of its directory.
const REAP_EXIT_SLACK_S = 5
// One tag per run: each sleep this file starts carries `300.<RUN_TAG><row>`, so a sweep finds it by its command line even when its owner died before it recorded the pid.
const RUN_TAG = String(100_000_000 + Math.floor(Math.random() * 900_000_000))

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** True once `done()` holds. It waits for that event, not for a stretch the script's grace sets: EVENT_WAIT_MS only ends a wait that never completes, so a slow host moves the finish and not the verdict. */
const untilEvent = (done: () => boolean): boolean => {
  const until = Date.now() + EVENT_WAIT_MS
  while (!done() && Date.now() < until) pause(200)
  return done()
}

/** True once the process is gone; a process Windows is still tearing down counts as alive. */
const untilGone = (pid: number): boolean => untilEvent(() => !alive(pid))

/** True once `pid` is gone, or answers with a command line that `isOurs` rejects: a freed Windows pid is handed to the next process started, so on a busy host a pid-only probe sees a stranger and reports our process still running. An unreadable command line counts as alive. */
const untilOurProcessGone = (pid: number, isOurs: (commandLine: string) => boolean): boolean => {
  const running = (): boolean => {
    if (!alive(pid)) return false
    const q = queryProcessCommandLine(pid)
    if (q.status === 'gone') return false
    return q.status === 'failed' || isOurs(q.commandLine)
  }
  return untilEvent(() => !running())
}

// The longest one wait for an event may last, only so a wait that never completes names its assertion before the row's own timeout (ROW_TIMEOUT_MS) ends it; it is no verdict on how long the event may take.
const EVENT_WAIT_MS = 120_000
// A row's own bound: the driver's spawn bound plus three waits of the cleanup process's grace and exit slack (the leg, its tree, the cleanup process); a row with no leg past the hook takes a fraction of it.
const ROW_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 3 * (REAP_GRACE_S + 2 * REAP_EXIT_SLACK_S) * 1000

describe('the pre-push cleanup process', { timeout: ROW_TIMEOUT_MS }, () => {
  let dir = ''
  let tag = ''
  // Every process a row may leave behind: its pid and the command-line pattern that proves it is ours.
  let tracked: Array<{ pid: number; ours: RegExp }> = []
  // Set by a row that starts a driver or a watched run, so its afterEach sweeps the processes carrying its tag.
  let spawned = false
  let rowSeq = 0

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
        // A row that started a process ends the shells carrying its directory and then every process carrying its tag, reading both again until nothing is left, so an owner that died before it recorded a pid, or a shell that starts its tagged child late, is still ended.
        if (spawned) endRowProcesses({ tagNeedle: `300.${tag}`, dirNeedle: path.basename(dir) })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    // A row whose cleanup ended the runner shows up as a vitest run that exits 0 with no summary; this names the row instead, while the worker still lives to say so.
    expect(alive(process.ppid), `the vitest runner (pid ${process.ppid}) was ended during this row`).toBe(true)
  }, ROW_TIMEOUT_MS)

  const file =(name: string): string => path.join(dir, name)
  const num = (name: string): number => Number(readFileSync(file(name), 'utf8').trim())
  const record = (): string => (existsSync(file('store/reaper-last.txt')) ? readFileSync(file('store/reaper-last.txt'), 'utf8') : '')
  // A seconds stamp the cleanup process wrote on its own clock ("hook gone: 41", "exit: 53"), or null when the record has none.
  const stamp = (name: string): number | null => {
    const m = new RegExp(`^${name}: (\\d+)$`, 'm').exec(record())
    return m === null ? null : Number(m[1])
  }
  // The ticks (one-second waits) the cleanup process took between seeing the hook gone and exiting, counted by the process itself: a slow command lengthens the seconds between two stamps but never the ticks, so the count does not move with host load. NaN when the record lacks either count.
  const ticksAfterHookGone = (): number => {
    const at = (name: string): number => {
      const m = new RegExp(`^ticks at ${name}: (\\d+)$`, 'm').exec(record())
      return m === null ? Number.NaN : Number(m[1])
    }
    return at('exit') - at('hook gone')
  }

  // The leg: records its pid and the pid of an msys `sleep` it starts as a child (with its Windows pids where /proc has them), then waits; with LEG_HOLD_S it holds that long and exits on its own, leaving the sleep an orphan.
  const writeLeg = (): void => {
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
  const driverState = (): string => `\ndriver turns: ${existsSync(file('turns')) ? readFileSync(file('turns'), 'utf8').trim() : 'none'}\ndriver last step: ${existsSync(file('step')) ? readFileSync(file('step'), 'utf8').trim() : 'none'}\nreaper record:\n${record()}`
  const runDriver = (extra: string[], env: Record<string, string> = {}, graceS?: number, status = 0): void => {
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

  // A driver that ends early names the statement it was on, so a run that stops partway says where it stood without a rerun.
  it('names the driver step it was on when the driver ends early', () => {
    let msg = ''
    try {
      runDriver(['exit 7'])
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg, 'the driver ended with status 7 and the failure text did not name the step it was on').toContain('driver last step: extra line 1 of 1')
  })

  // A cleanup process stand-in: it waits delayS seconds before it runs the real one (which writes `up`), or exits at once when delayS is empty.
  const writeStubReaper = (delayS: number | 'gate' | null): string => {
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

  // The stand-in is still starting until the driver's sixth turn, which is more than the old 5 s wait; the turn count proves it, with no clock.
  it.skipIf(!bashAvailable)('waits for a cleanup process that is slow to say it is up, and still runs the leg', () => {
    runDriver([], { STUB_REAPER_DIR: writeStubReaper('gate'), TICK_GO_AT: '6', TICK_S: '0.05' })
    expect(readFileSync(file('turns'), 'utf8').trim(), 'the cleanup process was up before the sixth turn, so the row proves nothing about a slow start').toBe('6')
    expect(existsSync(file('leg.winpid')), 'the leg never ran').toBe(true)
    expect(readFileSync(file('driver.out'), 'utf8')).not.toContain('cleanup process')
  })

  // A normal push is bounded by its hard stop, not by a count of turns: a cleanup process still starting after 25 turns is waited for.
  it.skipIf(!bashAvailable)('does not give up on a cleanup process still starting after 25 turns, before the hard stop', () => {
    runDriver([], { STUB_REAPER_DIR: writeStubReaper('gate'), TICK_GO_AT: '30', TICK_S: '0.05' })
    expect(readFileSync(file('turns'), 'utf8').trim(), 'the driver did not reach turn 30').toBe('30')
    expect(readFileSync(file('driver.out'), 'utf8'), 'the first start gave up at its turn limit and a second start carried the count to 30').not.toContain('did not come up')
    expect(existsSync(file('leg.winpid')), 'the leg never ran').toBe(true)
  })

  // Reads Z first, then S, then up: the wait polls through the Z read rather than judging the process dead.
  it.skipIf(!bashAvailable)('keeps polling through a zombie state read of a cleanup process that is still starting', () => {
    const stub = file('stub-zombie-first')
    mkdirSync(stub)
    // A stand-in that stays alive while the driver reads it; its sleep carries the row tag for the afterEach sweep.
    const script = path.join(stub, 'prepush-reaper.sh')
    writeFileSync(script, ['#!/usr/bin/env bash', `sleep 300.${tag}`, ''].join('\n'))
    chmodSync(script, 0o755)
    // proc_id is stubbed for cap_reaper_alive only; the third read writes up as the real cleanup process would.
    const lines = [
      'export D="$DRIVER_DIR"',
      'ROOT_DIR="$DRIVER_ROOT"',
      'LOG_DIR="$D/log"',
      'FAILED_STORE="$D/store/last-failed.json"',
      'PIDS=()',
      'HARD_FLAG=""',
      `source "${slash(CAP_SCRIPT)}"`,
      `CAP_SELF_DIR="${slash(stub)}"`,
      'n=0',
      'proc_id() {',
      '  ST=""',
      '  SS=""',
      '  [[ "${FUNCNAME[1]:-}" == cap_reaper_alive ]] || return 0',
      '  n=$((n + 1))',
      '  case "$n" in 1) ST=Z ;; *) ST=S ;; esac',
      '  if (( n == 3 )); then : >"$REAP_DIR/up"; fi',
      '}',
      'cap_reaper_start',
      'echo "STARTED"',
      '',
    ]
    writeFileSync(file('driver.sh'), lines.join('\n'))
    const out = openSync(file('driver.out'), 'w')
    spawned = true
    let r: SpawnSyncReturns<Buffer>
    try {
      r = spawnSyncOwned(GIT_BASH, [slash(file('driver.sh'))], {
        env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')) },
        stdio: ['ignore', out, out],
        timeout: SPAWN_TIMEOUT_MS,
        traceDir: dir,
      })
    } finally {
      closeSync(out)
    }
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.error, said).toBeUndefined()
    expect(r.status, said).toBe(0)
    expect(said).toContain('STARTED')
    expect(said, 'a zombie read was judged as dead and failed the wait with the budget notice').not.toContain('hard-stop budget')
  })

  // A zombie cleanup process is up only for the settle window: the push fails there, not at the hard stop.
  it.skipIf(!bashAvailable)('judges a zombie cleanup process dead after the settle window, not at the hard stop', () => {
    const stub = file('stub-zombie-always')
    mkdirSync(stub)
    // A stand-in that stays alive, so only the Z read decides; its sleep carries the row tag for the sweep.
    const script = path.join(stub, 'prepush-reaper.sh')
    writeFileSync(script, ['#!/usr/bin/env bash', `sleep 300.${tag}`, ''].join('\n'))
    chmodSync(script, 0o755)
    const lines = [
      'export D="$DRIVER_DIR"',
      'ROOT_DIR="$DRIVER_ROOT"',
      'LOG_DIR="$D/log"',
      'FAILED_STORE="$D/store/last-failed.json"',
      'PIDS=()',
      'HARD_FLAG=""',
      `source "${slash(CAP_SCRIPT)}"`,
      `CAP_SELF_DIR="${slash(stub)}"`,
      'proc_id() {',
      '  ST=""',
      '  SS=""',
      '  [[ "${FUNCNAME[1]:-}" == cap_reaper_alive ]] || return 0',
      '  ST=Z',
      '}',
      // Each tick advances the hook clock a second without waiting; the trap prints the ticks taken, not the clock, which real seconds move too.
      'TICKS=0',
      'cap_tick() { SECONDS=$((SECONDS + 1)); TICKS=$((TICKS + 1)); }',
      'trap \'echo "ticks=$TICKS"\' EXIT',
      'cap_reaper_start',
      'echo "STARTED"',
      '',
    ]
    writeFileSync(file('driver.sh'), lines.join('\n'))
    const out = openSync(file('driver.out'), 'w')
    spawned = true
    let r: SpawnSyncReturns<Buffer>
    try {
      r = spawnSyncOwned(GIT_BASH, [slash(file('driver.sh'))], {
        env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')) },
        stdio: ['ignore', out, out],
        timeout: SPAWN_TIMEOUT_MS,
        traceDir: dir,
      })
    } finally {
      closeSync(out)
    }
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.error, said).toBeUndefined()
    expect(r.status, said).toBe(1)
    expect(said, 'a zombie read stayed alive past the settle window').toContain('the cleanup process exited before it started')
    expect(said, 'the push waited for the hard stop instead of judging the zombie dead').not.toContain('hard-stop budget')
    const ticks = /ticks=(\d+)/.exec(said)
    expect(ticks, `the ticks were not reported: ${said}`).not.toBeNull()
    expect(Number(ticks?.[1]), 'ticks before the zombie was judged dead').toBeLessThanOrEqual(10)
  })

  // The cleanup process is alive and never says it is up, but its recorded start time is wrong, which is the last line the hook reads for it, so an anchor check reads it as gone at once. Judged by liveness it is still running: the push waits to the hard stop and fails with the budget notice, never the exited-before-start one.
  it.skipIf(!bashAvailable)('keeps waiting for a live cleanup process whose recorded start time is wrong', () => {
    const stub = file('stub-wrong-anchor')
    mkdirSync(stub)
    const script = path.join(stub, 'prepush-reaper.sh')
    writeFileSync(script, [
      '#!/usr/bin/env bash',
      'for ((i = 0; i < 600; i++)); do grep -q "^$$ pending " "$2/starts" 2>/dev/null && break; sleep 0.05; done',
      'printf \'%s 1\\n\' "$$" >>"$2/starts"',
      'while kill -0 "$1" 2>/dev/null; do sleep 0.05; done',
      '',
    ].join('\n'))
    chmodSync(script, 0o755)
    runDriver([], { STUB_REAPER_DIR: slash(stub), PREPUSH_HARD_STOP_S: '3' }, undefined, 1)
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'a live cleanup process was judged gone by its recorded start time').not.toContain('exited before it started')
    expect(said).toContain('hard-stop budget')
    expect(existsSync(file('leg.winpid')), 'a leg started with no cleanup process up').toBe(false)
  })

  // The cleanup process exits before it writes `up`: the push fails at once with a notice that says so, and no leg starts.
  it.skipIf(!bashAvailable)('fails the push with a notice when the cleanup process exits before it is up', () => {
    runDriver([], { STUB_REAPER_DIR: writeStubReaper(null) }, undefined, 1)
    expect(readFileSync(file('driver.out'), 'utf8')).toContain('the cleanup process exited before it started')
    expect(existsSync(file('leg.winpid')), 'a leg started with no cleanup process running').toBe(false)
  })

  // The cleanup process stays alive and never says it is up: the wait ends at the hard stop, lowered here through the existing PREPUSH_HARD_STOP_S override, the stand-in is ended, the push fails with the budget notice and no leg starts. The second case is a stand-in that ignores the first TERM, which is what a signal sent while the process is still starting looks like: one kill is not enough, the hook must confirm the process is gone and end it.
  for (const [name, ignoreTerm] of [['', false], [', even when it ignores TERM', true]] as const) {
  it.skipIf(!bashAvailable)(`fails the push at the hard stop when the cleanup process is alive but never up, and ends it${name}`, () => {
    const stub = file('stub-hang')
    mkdirSync(stub)
    // The stand-in records its own Windows pid first, never writes `up`, and ends by itself when the row's sentinel file is gone (the row removes it in `finally`) or after 300 ticks.
    const sentinel = file('stub.alive')
    writeFileSync(sentinel, '')
    const script = path.join(stub, 'prepush-reaper.sh')
    writeFileSync(script, ['#!/usr/bin/env bash', ...(ignoreTerm ? ["trap '' TERM"] : []), 'w=$$; if [[ -r "/proc/$$/winpid" ]]; then read -r w <"/proc/$$/winpid"; fi', 'echo "$w" >"$D/stub.winpid"', 'i=0; while [[ -e "$D/stub.alive" ]] && (( i < 300 )); do sleep 1; i=$((i + 1)); done', ''].join('\n'))
    chmodSync(script, 0o755)
    try {
      runDriver([], { STUB_REAPER_DIR: slash(stub), PREPUSH_HARD_STOP_S: '3' }, undefined, 1)
      expect(readFileSync(file('driver.out'), 'utf8')).toContain('the cleanup process was not up by the 3s hard-stop budget')
      expect(existsSync(file('leg.winpid')), 'a leg started with no cleanup process up').toBe(false)
      // The stand-in writes its pid before anything else, so the pid file must exist by the time the hook has waited out its stop.
      expect(untilEvent(() => existsSync(file('stub.winpid'))),'the stand-in never recorded its pid, so it never ran').toBe(true)
      const stubPid = num('stub.winpid')
      expect(untilOurProcessGone(stubPid, (c) => /prepush-reaper/.test(c)), `the stand-in cleanup process ${stubPid} is still running after the hook failed the push`).toBe(true)
    } finally {
      rmSync(sentinel, { force: true })
      // Tracked on every path, so the afterEach ends the stand-in even when an assertion failed before its pid was read.
      if (existsSync(file('stub.winpid'))) tracked.push({ pid: num('stub.winpid'), ours: /prepush-reaper/ })
    }
  })
  }

  // The cap derives the default hard stop in bash because it must bound the start wait before node is asked; this keeps the two from drifting apart.
  it('names the same default hard stop as the budget module', () => {
    const n = Number(/^HARD_STOP_DEFAULT_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
    expect(n, 'HARD_STOP_DEFAULT_S=<seconds> was not found in prepush-cap.sh').toBe(HARD_STOP_DEFAULT_S)
  })

  it.skipIf(!bashAvailable)('ends a leg and its tree within the grace after the hook exits, and exits itself', () => {
    runDriver([], { EXEC_AFTER_ANCHOR: '1' })
    expect(untilGone(num('leg.winpid')), 'the leg outlived the hook').toBe(true)
    expect(untilGone(num('sleep.winpid')), 'the leg tree outlived the hook').toBe(true)
    expect(untilGone(num('reaper.winpid')), 'the cleanup process is still running').toBe(true)
    expect(ticksAfterHookGone(), `the cleanup process took more ticks than the grace after the hook was gone\n${record()}`).toBeLessThanOrEqual(REAP_GRACE_S + 2)
    expect(record()).toContain(`ended: ${num('leg.pid')}`)
    // exec changes the leg's identity only under msys, so only win32 records a re-anchor
    if (process.platform === 'win32') {
      expect(record(), 'the leg exec landed after its anchor, so the cleanup process must re-anchor it').toContain(`reanchored: ${num('leg.pid')}`)
    } else {
      expect(record(), 'exec keeps the leg pid and start time here, so no re-anchor is recorded').not.toContain('reanchored:')
    }
    expect(record()).not.toContain('left running')
    expect(readdirSync(file('tmp')).filter((n) => n.startsWith('tg-reap.'))).toEqual([])
  })

  // taskkill /T ends the leg's bash and its native children but leaves an msys child (the sleep): the cleanup process finds that child before the leg dies and ends it directly.
  it.skipIf(!bashAvailable)('ends an msys child that taskkill leaves behind', () => {
    runDriver([])
    expect(untilGone(num('sleep.winpid')), 'the sleep under the leg outlived the hook').toBe(true)
    expect(untilGone(num('reaper.winpid'))).toBe(true)
    expect(record()).toContain(`ended: ${num('sleep.pid')}`)
  })

  // The leg exits on its own while the hook is still running and leaves its sleep orphaned, with no parent to find it by: the leg is released only after the record shows the cleanup process tracking the sleep, then it ends the sleep when the hook is gone.
  it.skipIf(!bashAvailable)('ends an orphan whose leg exited before the hook did', () => {
    runDriver(['s=$(<"$D/sleep.pid"); t=0', 'until [[ -r "$D/store/reaper-last.txt" && "$(<"$D/store/reaper-last.txt")" == *"tracking: $s "* ]] || (( t >= 60 )); do cap_tick; t=$((t + 1)); done', ': >"$D/release"', 'wait "$LEG" || true'], { LEG_HOLD_S: '1' })
    expect(untilGone(num('sleep.winpid')), 'the orphaned sleep outlived the hook').toBe(true)
    expect(untilGone(num('reaper.winpid'))).toBe(true)
    expect(record()).toContain(`ended: ${num('sleep.pid')}`)
  })

  // Every taskkill hangs: a bash stub that writes its Windows pid to hung-taskkill.pids at once, then sleeps. The pid is written before anything can wait on it, so a row reads the file after an event it owns (the cleanup process's exit, the leg's end), never after a poll for the file.
  const writeHangTaskkill = (): string => {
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
  const hungTaskkillPids = (): number[] =>
    existsSync(file('hung-taskkill.pids'))
      ? readFileSync(file('hung-taskkill.pids'), 'utf8')
          .split('\n')
          .map((l) => Number(l.trim()))
          .filter((p) => Number.isInteger(p) && p > 1)
      : []
  const trackHungTaskkills = (): void => {
    for (const pid of hungTaskkillPids()) tracked.push({ pid, ours: /taskkill/i })
  }

  // Windows only: every taskkill hangs, so no tree kill ends anything inside its window; the cleanup process cuts each at the kill window, ends the tree itself, and leaves no taskkill behind. The cleanup process's exit is the event after which the stub's record is complete.
  it.skipIf(process.platform !== 'win32' || !bashAvailable)('ends a leg whose every taskkill hangs, and leaves no taskkill running', () => {
    try {
      runDriver([], { STUB_BIN: writeHangTaskkill() })
    } finally {
      // Every hung taskkill tree is ended on every path, whether or not the cleanup process ended it.
      trackHungTaskkills()
    }
    expect(untilGone(num('reaper.winpid')), 'the cleanup process is still running').toBe(true)
    trackHungTaskkills()
    expect(hungTaskkillPids().length, 'taskkill was never run').toBeGreaterThan(0)
    expect(untilGone(num('leg.winpid')), 'the leg outlived the hook').toBe(true)
    expect(untilGone(num('sleep.winpid')), 'the leg tree outlived the hook').toBe(true)
    for (const p of hungTaskkillPids()) expect(untilOurProcessGone(p, (c) => /taskkill/i.test(c)), `hung taskkill ${p} is still running\n${record()}\n${readFileSync(file('hung-taskkill.pids'), 'utf8')}`).toBe(true)
  })

  // The hook is still running when a leg is asked for and every taskkill hangs: the cleanup process ends the leg directly when the kill window is over, not only after the hook has gone. A gate on the hook being gone left such a leg alive for the hook's whole tail (41.7 s after the stop in a stamped run), so a short stub leg ended on its own first. The driver stands for the hook: it asks, then polls for 25 ticks, and records whether the leg was gone while it was still the hook.
  it.skipIf(process.platform !== 'win32' || !bashAvailable)('ends a leg whose every taskkill hangs while the hook is still running', () => {
    const asked = ['cap_request_kill "$LEG"', 't=0; until ! kill -0 "$LEG" 2>/dev/null || (( t >= 25 )); do cap_tick; t=$((t + 1)); done', 'if kill -0 "$LEG" 2>/dev/null; then echo alive >"$D/leg.state"; else echo gone >"$D/leg.state"; fi']
    try {
      runDriver(asked, { STUB_BIN: writeHangTaskkill() })
    } finally {
      trackHungTaskkills()
    }
    expect(hungTaskkillPids().length, 'taskkill was never run').toBeGreaterThan(0)
    expect(readFileSync(file('leg.state'), 'utf8').trim(), 'the leg was still alive while the hook ran, 25 s after it was asked for').toBe('gone')
  })

  // A process the cleanup process cannot end is named, not hidden: kill is shadowed in every bash of the run (BASH_ENV) so a -KILL of the marked sleep does nothing, and taskkill is a stub that ends nothing. The record carries `left running: <pid>`, the cleanup process still exits by its deadline, and the afterEach ends the sleep.
  it.skipIf(!bashAvailable)('names a process it cannot end as left running, and exits by its deadline', () => {
    const bin = file('bin')
    mkdirSync(bin)
    const taskkill = path.join(bin, 'taskkill')
    writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(taskkill, 0o755)
    const shadow = file('kill-shadow.sh')
    writeFileSync(
      shadow,
      ['kill() {', '  local a m=""', '  if [[ -r "$DRIVER_DIR/sleep.pid" ]]; then read -r m <"$DRIVER_DIR/sleep.pid" || true; fi', '  for a in "$@"; do', '    if [[ -n "$m" && "$a" == "$m" && "$*" == *-KILL* ]]; then return 0; fi', '  done', '  builtin kill "$@"', '}', ''].join('\n'),
    )
    const graceS = REAP_GRACE_S
    runDriver([], { BASH_ENV: slash(shadow), STUB_BIN: slash(bin) }, graceS)
    // The cleanup process ends the leg's bash itself; only the shadowed sleep stays.
    expect(untilEvent(() => !alive(num('leg.winpid'))), 'the leg outlived the hook').toBe(true)
    expect(untilEvent(() => !alive(num('reaper.winpid'))), 'the cleanup process outlived its deadline').toBe(true)
    expect(record()).toContain(`left running: ${num('sleep.pid')}`)
    expect(alive(num('sleep.winpid')), 'the shadowed sleep was ended after all, so the row proves nothing').toBe(true)
  })

  // A shadow of proc_id, sourced after the real one: the first read of the tracked sleep (DRIVER_SHADOW=first) or every read of it (DRIVER_SHADOW=always) comes back empty, as a failed /proc read does. Written in a file, so no backslash reaches a shell.
  const procShadow = (): string =>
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
  const taskkillStub = (): string => {
    const bin = file('bin')
    mkdirSync(bin)
    const taskkill = path.join(bin, 'taskkill')
    writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(taskkill, 0o755)
    return bin
  }
  // An identity read that comes back empty once, for a pid that still exists, is unknown rather than gone: the sleep is ended on a later read, and the record holds no "left running" for it.
  it.skipIf(!bashAvailable)('ends a process whose first identity read came back empty', () => {
    const shadow = file('proc-shadow.sh')
    writeFileSync(shadow, procShadow())
    runDriver([], { BASH_ENV: slash(shadow), STUB_BIN: slash(taskkillStub()), DRIVER_SHADOW: 'first' }, REAP_GRACE_S)
    expect(untilGone(num('reaper.winpid')), 'the cleanup process outlived its deadline').toBe(true)
    expect(alive(num('sleep.winpid')), 'the sleep survived an empty first identity read').toBe(false)
    // The sleep is in the set the kill starts with (an unknown identity is pending, not gone), so the record's "ending:" line names it.
    expect(record(), 'the record does not name the sleep among the processes it ends').toMatch(new RegExp(`^ending:.* ${num('sleep.pid')}( |$)`, 'm'))
    expect(record()).toContain(`ended: ${num('sleep.pid')}`)
    expect(record()).not.toContain(`left running: ${num('sleep.pid')}`)
  })

  // An identity that is never readable while its pid exists is not signaled (Ruling 48): the sleep is named with the reason, once, and the cleanup process still exits by its deadline.
  it.skipIf(!bashAvailable)('names a process whose identity is never readable as left running, and exits by its deadline', () => {
    const shadow = file('proc-shadow.sh')
    writeFileSync(shadow, procShadow())
    runDriver([], { BASH_ENV: slash(shadow), STUB_BIN: slash(taskkillStub()), DRIVER_SHADOW: 'always' }, REAP_GRACE_S)
    expect(untilGone(num('reaper.winpid')), 'the cleanup process outlived its deadline').toBe(true)
    expect(alive(num('sleep.winpid')), 'the sleep was signaled without a readable identity').toBe(true)
    expect(record()).toContain(`identity unreadable: ${num('sleep.pid')}`)
    expect(record().split(`left running: ${num('sleep.pid')}`).length - 1, record()).toBe(1)
  })

  // A leg whose own -KILL is shadowed still ends once its only child is ended (its script has nothing left to run), so "ended" is the true record for it and "left running" would be the false one. A smoke row once expected "left running" from such a leg and got "ended" (2026-11-01): the record was right, the stub leg's last command was a child that the cleanup process ended. The record may say "ended" only for a leg that is gone, so the row checks both.
  it.skipIf(!bashAvailable)('records a leg as ended, and it is gone, when ending its child lets it finish', () => {
    const bin = file('bin')
    mkdirSync(bin)
    const taskkill = path.join(bin, 'taskkill')
    writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(taskkill, 0o755)
    const shadow = file('kill-shadow.sh')
    writeFileSync(
      shadow,
      ['kill() {', '  local a m=""', '  if [[ -r "$DRIVER_DIR/leg.pid" ]]; then read -r m <"$DRIVER_DIR/leg.pid" || true; fi', '  for a in "$@"; do', '    if [[ -n "$m" && "$a" == "$m" && "$*" == *-KILL* ]]; then return 0; fi', '  done', '  builtin kill "$@"', '}', ''].join('\n'),
    )
    const graceS = REAP_GRACE_S
    runDriver([], { BASH_ENV: slash(shadow), STUB_BIN: slash(bin) }, graceS)
    expect(untilGone(num('reaper.winpid')), 'the cleanup process outlived its deadline').toBe(true)
    expect(untilGone(num('leg.winpid')), 'the leg is still running, so a record of it as ended would be false').toBe(true)
    expect(record()).toContain(`ended: ${num('leg.pid')}`)
    expect(record()).not.toContain('left running')
  })

  // The grace runs from the hook's death, not from when the cleanup process next looks: it is inside the end of a request (the 5 s kill window and 3 confirm ticks, since the shadowed sleep never dies) when the driver, standing for the hook, exits one tick after asking. The exit was stamped when that request was done, so it came up to 8 s past the grace and a smoke row's deadline (grace + 10 s) was missed once in nine runs (2026-11-01).
  it.skipIf(!bashAvailable)('exits by the grace after the hook is gone even when it was ending a request at that moment', () => {
    const bin = file('bin')
    mkdirSync(bin)
    const taskkill = path.join(bin, 'taskkill')
    writeFileSync(taskkill, '#!/usr/bin/env bash\nexit 0\n')
    chmodSync(taskkill, 0o755)
    const shadow = file('kill-shadow.sh')
    writeFileSync(
      shadow,
      ['kill() {', '  local a m=""', '  if [[ -r "$DRIVER_DIR/sleep.pid" ]]; then read -r m <"$DRIVER_DIR/sleep.pid" || true; fi', '  for a in "$@"; do', '    if [[ -n "$m" && "$a" == "$m" && "$*" == *-KILL* ]]; then return 0; fi', '  done', '  builtin kill "$@"', '}', ''].join('\n'),
    )
    const graceS = REAP_GRACE_S
    runDriver(['cap_request_kill "$LEG"', 'cap_tick'], { BASH_ENV: slash(shadow), STUB_BIN: slash(bin) }, graceS)
    // The exit is awaited as an event; the grace is then read off the cleanup process's own clock, the stamps it wrote when it first saw the hook gone and when it exited, so host load moves neither.
    expect(untilGone(num('reaper.winpid')), 'the cleanup process did not exit').toBe(true)
    const gone = stamp('hook gone')
    const exited = stamp('exit')
    expect(gone, `the record has no hook-gone stamp\n${record()}`).not.toBeNull()
    expect(exited, `the record has no exit stamp\n${record()}`).not.toBeNull()
    expect((exited ?? 0) - (gone ?? 0), 'the cleanup process quit before the grace counted from the hook exit').toBeGreaterThanOrEqual(graceS - 1)
    // The upper bound counts ticks, not seconds: each tick lasts at least a second, so the process cannot take more of them than the grace plus 2 (1 for the stamp's rounding, 1 for the turn the loop takes to see the grace has run out), however slow its other commands are.
    expect(ticksAfterHookGone(), `the cleanup process outlived the grace counted from the hook exit\n${record()}`).toBeLessThanOrEqual(graceS + 2)
  })

  // The cleanup process's functions, sourced without its loop (REAP_SOURCE_ONLY) and driven directly, one line of "name=value" output per probe. `winpid_of` is redefined after the source to stand for what /proc answers.
  const runLib = (body: string[]): Record<string, string> => {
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

  // The hook's identity is its start time (field 22 of /proc/<pid>/stat), not its pid: a reused pid is another process, and an identity that cannot be read is gone, so the cleanup process fails closed rather than reading an unknown hook as alive for good.
  it.skipIf(!bashAvailable)('takes the hook for gone when its start time cannot be read, belongs to another process, or it is a zombie', () => {
    const got = runLib([
      'proc_id "$OWNER"; OWNER_START=$SS',
      'proc_id() { ST=S; SS=$OWNER_START; }',
      'owner_alive && echo same=alive || echo same=gone',
      'proc_id() { ST=S; SS=""; }',
      'owner_alive && echo unreadable=alive || echo unreadable=gone',
      'proc_id() { ST=S; SS=999999; }',
      'owner_alive && echo reused=alive || echo reused=gone',
      'proc_id() { ST=Z; SS=$OWNER_START; }',
      'owner_alive && echo zombie=alive || echo zombie=gone',
    ])
    expect(got.same, 'the hook with its own start time is gone').toBe('alive')
    expect(got.unreadable, 'an unreadable start time was taken for the hook being alive').toBe('gone')
    expect(got.reused, 'a start time that belongs to another process was taken for the hook').toBe('gone')
    expect(got.zombie, 'a zombie hook was taken for alive').toBe('gone')
  })

  // The absolute deadline is checked by backstop, which every loop calls: with no life limit and no hook gone, a process past its deadline ends, and one inside it keeps running.
  it.skipIf(!bashAvailable)('backstop ends a process past its absolute deadline, and not one inside it', () => {
    // The past-deadline case ends the copy itself, which this harness cannot survive (it requires status 0); the subshell test below asserts it.
    const got = runLib([
      '( START=$SECONDS; DEADLINE=$((SECONDS + 600)); LIFE=0; GONE_AT=""; backstop; echo inside=survived )',
    ])
    expect(got.inside, 'a process inside its absolute deadline stopped itself').toBe('survived')
  })

  // A backstop reached inside a subshell past the deadline ends the whole copy: its exit alone would end only the subshell and leave the loop that called it running.
  it.skipIf(!bashAvailable)('backstop past its deadline inside a subshell ends the copy, not only the subshell', () => {
    mkdirSync(file('rd'), { recursive: true })
    const script = [
      'export REAP_SOURCE_ONLY=1',
      `source "${slash(REAPER_SCRIPT)}" "$$" "$DRIVER_DIR/rd" "$DRIVER_DIR/sub-record.txt" 0 30 5`,
      '( START=$((SECONDS - 1000)); DEADLINE=$((SECONDS - 1)); LIFE=0; GONE_AT=""; backstop; echo inner=survived )',
      'echo outer=continued',
      '',
    ].join('\n')
    writeFileSync(file('sub.sh'), script)
    const out = openSync(file('sub.out'), 'w')
    // The backstop ends the copy with SIGTERM on purpose (POSIX); that signal is the one expected, and the output below decides the row.
    spawnSyncOwned(GIT_BASH, [slash(file('sub.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir, expectSignal: 'SIGTERM' })
    closeSync(out)
    const said = readFileSync(file('sub.out'), 'utf8')
    expect(said, 'a subshell past the absolute deadline left the copy running its loop').not.toContain('outer=continued')
  })

  // finish ends the watchdog only while the start time recorded at its launch still matches: a pid reused since then is another process and is left alone, and a watchdog with its recorded identity is ended.
  it.skipIf(!bashAvailable)('finish leaves a watchdog whose pid was reused alone, and ends one that still has its launch identity', () => {
    // The stand-in watchdog is a builtin-only subshell, as the real one is (a function forked with `&`, never exec'd). An exec'd stand-in such as `sleep` changes its start time when its exec completes, so a start read right after the fork can differ from the one read later: 5 of 80 forks did under six parallel probes, 0 of 480 for a subshell. `wait` returns when the stand-in ends: 137 when finish killed it, 142 when its own read timed out first.
    const standIn = (secs: number): string[] => [`mkfifo "$DRIVER_DIR/wd${secs}.fifo"`, `( [ -p "$DRIVER_DIR/wd${secs}.fifo" ] || exit 1; read -r -t ${secs} <>"$DRIVER_DIR/wd${secs}.fifo" || exit 142 ) & WD_PID=$!`]
    const reused = runLib([
      ...standIn(15),
      'WD_START=999999',
      'finish',
      'wait "$WD_PID"; echo reused_status=$?',
      'kill -KILL "$WD_PID" 2>/dev/null || true',
    ])
    expect(reused.reused_status, 'finish ended a watchdog whose start time was not the one recorded at its launch').toBe('142')
    const matched = runLib([
      ...standIn(120),
      'proc_id "$WD_PID"; WD_START=$SS',
      'finish',
      'wait "$WD_PID"; echo matched_status=$?',
      'kill -KILL "$WD_PID" 2>/dev/null || true',
    ])
    expect(matched.matched_status, 'finish left running a watchdog that still had its launch identity').toBe('137')
  })

  // Ruling 48: finish and cut_jobs signal an entry only once its start time is recorded. An entry in the tick that registered it has an unknown identity, so it is left alone; one tick later it is anchored and ended. 142 is the stand-in's own read timing out (never signaled), 137 is a KILL.
  it.skipIf(!bashAvailable)('finish and cut_jobs leave an entry whose start time is not yet recorded alone, and end it once it is', () => {
    const run = (site: string, ticks: number, secs: number): string => {
      const out = runLib([
        `mkfifo "$DRIVER_DIR/ent${site}${ticks}.fifo"`,
        `( [ -p "$DRIVER_DIR/ent${site}${ticks}.fifo" ] || exit 1; read -r -t ${secs} <>"$DRIVER_DIR/ent${site}${ticks}.fifo" || exit 142 ) & P=$!`,
        'TICKS=0',
        'add_known "$P" "$P" 1',
        `TICKS=${ticks}`,
        site === 'finish' ? 'finish' : 'TK_JOBS=" $P "; cut_jobs',
        'wait "$P"; echo status=$?',
        'kill -KILL "$P" 2>/dev/null || true',
      ])
      return out.status ?? ''
    }
    for (const site of ['finish', 'cut_jobs']) {
      expect(run(site, 0, 12), `${site} signaled an entry registered in the current tick, whose identity is unknown`).toBe('142')
      expect(run(site, 2, 120), `${site} left an anchored entry running`).toBe('137')
    }
  })

  // With no start time read at all (no /proc and no ps, simulated by stubbing the reader) the cleanup process keeps watching a live owner, and stops once that owner is gone.
  it.skipIf(!bashAvailable)('keeps watching an owner whose start time cannot be read until the owner is gone', () => {
    const got = runLib([
      'proc_id() { ST=""; SS=""; }',
      'OWNER_START=""',
      'owner_alive && echo watching=yes || echo watching=no',
      'sleep 0 & OWNER=$!; wait "$OWNER"',
      'owner_alive && echo gone_watching=yes || echo gone_watching=no',
    ])
    expect(got.watching, 'the cleanup process stopped watching a live owner whose start time cannot be read').toBe('yes')
    expect(got.gone_watching, 'the cleanup process kept watching an owner that is gone').toBe('no')
  })

  // Two cleanup processes spun one core each for about 7 hours after their hook was gone (2026-11-11), far past their 630 s life limit. A tick whose timed read returns at once (a closed or broken descriptor, an EOF) turns the loop into a busy spin, so a tick that did not time out must still take its second.
  it.skipIf(!bashAvailable)('takes its second per tick even when the timed read returns at once, so the loop cannot spin', () => {
    // $SECONDS, not $EPOCHREALTIME (bash 5; empty on macOS bash 3.2): three ticks add at least 3, a spin adds at most 1.
    const got = runLib(['exec 9<&-', 't0=$SECONDS', 'tick; tick; tick', 'echo ticksecs=$(( SECONDS - t0 ))'])
    expect(Number(got.ticksecs), 'three ticks with a broken descriptor took under 3 s, so each returned at once and the loop would spin').toBeGreaterThanOrEqual(3)
  })

  // The stated bounds hold from inside any loop: a pass that never reaches the main loop's life and grace tests still ends the process once the life limit plus grace plus kill window is over, or the grace plus kill window after the hook's death. The past cases end the copy itself (backstop_exit TERMs it), which this harness cannot survive, so each runs in its own spawned copy; only the case inside its bounds runs here.
  it.skipIf(!bashAvailable)('ends itself from inside a loop once its life limit or its grace after the hook is gone is far past', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=$$; proc_id $$; K_START[0]=$SS; K_GONE[0]=""',
      '( START=$((SECONDS - 1000)); LIFE=0; ent_alive 0; echo nolimit=survived )',
    ])
    expect(got.nolimit, 'a run with no life limit and a live hook must not stop itself').toBe('survived')
    const past: Array<[string, string, string]> = [
      ['life', 'START=$((SECONDS - 1000)); LIFE=10; GRACE=30; WIN=5', 'a process far past its life limit kept running inside a loop'],
      ['gone', 'GONE_AT=$((SECONDS - 1000)); GRACE=30; WIN=5', 'a process far past its grace after the hook was gone kept running inside a loop'],
    ]
    for (const [tag, setup, what] of past) {
      mkdirSync(file(`past-${tag}`), { recursive: true })
      const script = [
        'export REAP_SOURCE_ONLY=1',
        `source "${slash(REAPER_SCRIPT)}" "$$" "$DRIVER_DIR/past-${tag}" "$DRIVER_DIR/past-${tag}-record.txt" 0 30 5`,
        'K_N=1; K_PID[0]=$$; proc_id $$; K_START[0]=$SS; K_GONE[0]=""',
        'echo started=1',
        `( ${setup}; ent_alive 0; echo ${tag}=survived )`,
        'echo outer=continued',
        '',
      ].join('\n')
      writeFileSync(file(`past-${tag}.sh`), script)
      const out = openSync(file(`past-${tag}.out`), 'w')
      // The backstop ends the copy with SIGTERM on purpose (POSIX); that signal is the one expected, and the output below decides the row.
      spawnSyncOwned(GIT_BASH, [slash(file(`past-${tag}.sh`))], { env: { ...process.env, DRIVER_DIR: slash(dir), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir, expectSignal: 'SIGTERM' })
      closeSync(out)
      const said = readFileSync(file(`past-${tag}.out`), 'utf8')
      expect(said, 'the copy never started, so its exit proves nothing').toContain('started=1')
      expect(said, what).not.toContain('outer=continued')
    }
  })

  // A zombie read inside the settle window is a fork: the entry stays alive, not gone, and anchors on exec.
  it.skipIf(!bashAvailable)('keeps an entry caught as a zombie inside the settle window alive, then anchors it on exec', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=424242; K_START[0]=""; K_BORN[0]=$TICKS; K_GONE[0]=""',
      'proc_id() { ST=Z; SS=424242; }',
      'ent_alive 0; echo young_z=$?',
      'echo gone_after_young="${K_GONE[0]}"',
      'proc_id() { ST=S; SS=424242; }',
      'TICKS=$((TICKS + 1))',
      'ent_alive 0; echo execed=$?',
      'echo anchored="${K_START[0]}"',
      'K_START[0]=""; K_GONE[0]=""; K_BORN[0]=0; TICKS=$SETTLE_TICKS',
      'proc_id() { ST=Z; SS=424242; }',
      'ent_alive 0; echo old_z=$?',
    ])
    expect(got.young_z, 'a zombie read inside the settle window read the entry gone, so a kill request skips a leg caught mid-fork').toBe('0')
    expect(got.gone_after_young, 'a zombie read inside the settle window set the entry gone for good').toBe('')
    expect(got.execed, 'an entry that execed after its settle window read dead').toBe('0')
    expect(got.anchored, 'an entry that execed did not anchor its start time').toBe('424242')
    expect(got.old_z, 'a zombie read at the end of the settle window read alive').toBe('1')
  })

  // Ruling 41: a kill for a leg read as a zombie waits until the leg anchors, then signals it.
  it.skipIf(!bashAvailable)('holds a kill request for a leg caught as a zombie until it anchors, then signals it', () => {
    for (const zt of [1, 4]) {
      const got = runLib([
        'K_N=1; K_PID[0]=424242; K_TOP[0]=424242; K_JOB[0]=""; K_START[0]=""; K_BORN[0]=$TICKS; K_GONE[0]=""',
        'sync_pids() { :; }',
        `proc_id() { SS=424242; if (( TICKS < ${zt} )); then ST=Z; else ST=S; fi; }`,
        'proc_is_same() { [[ "$1" == 424242 && "$2" == 424242 ]]; }',
        'SIG=""; kill() { if [[ "$1" == -KILL ]]; then SIG+="$2@$TICKS "; return 0; fi; builtin kill "$@"; }',
        'do_kill " 424242 "',
        'echo "first=${SIG%% *}"',
      ])
      expect(got.first, `the first signal for a leg that reads S from tick ${zt} (empty: none sent): ${JSON.stringify(got)}`).toBe(`424242@${zt}`)
    }
  })

  // No signal before an entry's start time is recorded (ent_ours), not even in its registering tick.
  it.skipIf(!bashAvailable)('taskkills no leg in the tick that registers it, before its start time is recorded', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=424242; K_TOP[0]=424242; K_JOB[0]=""; K_START[0]=""; K_BORN[0]=$TICKS; K_GONE[0]=""',
      'sync_pids() { :; }',
      'proc_id() { SS=424242; ST=S; }',
      'proc_is_same() { [[ "$1" == 424242 && "$2" == 424242 ]]; }',
      'winpid_of() { W=777; }',
      'WIN=1',
      'rm -f "$DRIVER_DIR/tk.txt"',
      'taskkill() { echo "$TICKS" >>"$DRIVER_DIR/tk.txt"; }',
      'kill() { :; }',
      'do_kill " 424242 "',
      'echo "tk=$(head -n 1 "$DRIVER_DIR/tk.txt" 2>/dev/null)"',
    ])
    expect(got.tk, `the taskkill of a leg in the tick that registered it (empty: none sent): ${JSON.stringify(got)}`).toBe('1')
  })

  // Descendant registered in tick 1, its leg dead by tick 1: signaled only once anchored at tick 2.
  it.skipIf(!bashAvailable)('signals no descendant before its start time is recorded, once its leg is gone', () => {
    const got = runLib([
      'K_N=2; K_PID[0]=424242; K_TOP[0]=424242; K_JOB[0]=""; K_START[0]=""; K_BORN[0]=-1; K_GONE[0]=""',
      'K_PID[1]=425000; K_TOP[1]=424242; K_JOB[1]=""; K_START[1]=""; K_BORN[1]=1; K_GONE[1]=""',
      'sync_pids() { :; }',
      'proc_id() { SS=$1; ST=S; }',
      'proc_is_same() { [[ "$1" == 425000 ]] || (( TICKS < 1 )); }',
      'exec_continues() { return 1; }',
      'winpid_of() { W=777; }',
      'WIN=1',
      'taskkill() { :; }',
      'SIG=""; kill() { [[ "$1" == -KILL && "$2" == 425000 ]] && SIG+="K$2@$TICKS "; return 0; }',
      'do_kill " 424242 "',
      'echo "first=${SIG%% *}"',
    ])
    expect(got.first, `a descendant signaled before its start time was recorded (empty: none sent): ${JSON.stringify(got)}`).toBe('K425000@2')
  })

  // An exec keeps pid and parent: a pid reused under another parent is refused, recorded, never signaled.
  it.skipIf(!bashAvailable)('refuses to re-anchor a pid reused under another parent, and never signals it', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=424242; K_START[0]=""; K_PPID[0]=""; K_BORN[0]=0; K_GONE[0]=""; K_SEEN[0]=""',
      'SIG=""; kill() { if [[ "$1" == -KILL ]]; then SIG+="$2 "; return 0; fi; builtin kill "$@"; }',
      'proc_id() { ST=S; SS=111; PP=500; }',
      'TICKS=1; ent_alive 0; echo anchored_pp="${K_PPID[0]}"',
      'proc_id() { ST=S; SS=222; PP=600; }',
      'TICKS=2; ent_alive 0; echo reused=$?',
      'SEL=" 0 "; kill_entries',
      'echo signaled="$SIG"',
      'echo refused=$(grep -c "^refused-reanchor: 424242$" "$DRIVER_DIR/lib-record.txt")',
    ])
    expect(got.anchored_pp, 'the anchor did not record the parent pid').toBe('500')
    expect(got.reused, 'a pid reused under another parent was re-anchored as the same process').toBe('1')
    expect(got.signaled, 'a pid reused under another parent was signaled').toBe('')
    expect(got.refused, 'the refused re-anchor was not recorded as refused-reanchor').toBe('1')
  })

  it.skipIf(!bashAvailable)('re-anchors a pid that execs under the same parent on the next tick', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=424242; K_START[0]=""; K_PPID[0]=""; K_BORN[0]=0; K_GONE[0]=""; K_SEEN[0]=""',
      'proc_id() { ST=S; SS=111; PP=500; }',
      'TICKS=1; ent_alive 0',
      'proc_id() { ST=S; SS=222; PP=500; }',
      'TICKS=2; ent_alive 0; echo execed=$?',
      'echo start="${K_START[0]}"',
      'echo gone="${K_GONE[0]}"',
    ])
    expect(got.execed, 'a same-parent exec on the next tick was not seen as the same process').toBe('0')
    expect(got.start, 'the same-parent exec did not re-anchor the new start time').toBe('222')
    expect(got.gone).toBe('')
  })

  it.skipIf(!bashAvailable)('refuses a re-anchor whose last identity proof is older than the previous tick', () => {
    const got = runLib([
      'K_N=1; K_PID[0]=424242; K_START[0]=""; K_PPID[0]=""; K_BORN[0]=0; K_GONE[0]=""; K_SEEN[0]=""',
      'proc_id() { ST=S; SS=111; PP=500; }',
      'TICKS=1; ent_alive 0',
      'proc_id() { ST=S; SS=222; PP=500; }',
      'TICKS=3; ent_alive 0; echo stale=$?',
      'echo gone="${K_GONE[0]}"',
    ])
    expect(got.stale, 'a re-anchor on a proof two ticks old was accepted').toBe('1')
    expect(got.gone).toBe('1')
  })

  it.skipIf(!bashAvailable)('does not re-anchor a same-parent pid that then reads as a zombie or X', () => {
    for (const st of ['Z', 'X']) {
      const got = runLib([
        'K_N=1; K_PID[0]=424242; K_START[0]=""; K_PPID[0]=""; K_BORN[0]=0; K_GONE[0]=""; K_SEEN[0]=""',
        'proc_id() { ST=S; SS=111; PP=500; }',
        'TICKS=1; ent_alive 0',
        `proc_id() { ST=${st}; SS=222; PP=500; }`,
        'TICKS=2; ent_alive 0; echo reread=$?',
        'echo gone="${K_GONE[0]}"',
      ])
      expect(got.reread, `a ${st} read re-anchored the entry`).toBe('1')
      expect(got.gone, `a ${st} read did not set the entry gone`).toBe('1')
    }
  })

  // Two cleanup processes spun a core each for 7 to 13 hours past their hook and life limit (11-11, 11-17). The tick fix did not end the second pair, so the process is also bounded from outside and by its directory. The driver stays up as the parent (an orphaned stopped process is continued) and ends the hook last. `mid` runs once the cleanup process is up, then the driver waits for its exit.
  const runWatched = (life: number, mid: string[]): number | null => {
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

  // A small life limit ends the cleanup process while its hook is still alive, well before the absolute deadline it also carries.
  it.skipIf(!bashAvailable)('exits by its life limit while its hook is still alive', () => {
    const status = runWatched(3, [])
    expect(status, 'the cleanup process outlived its life limit with its hook alive').toBe(0)
    expect(record(), 'the cleanup process left no exit stamp').toContain('exit: ')
  })

  it.skipIf(!bashAvailable)('exits when its own directory is gone, though its hook lives', () => {
    const status = runWatched(600, ['rm -rf "$D/rd"'])
    expect(status, 'the cleanup process outlived its removed directory').toBe(0)
  })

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

  // A mkfifo stand-in: for a cleanup process's own directory (its name carries tg-reap.) it records its Windows pid and sleeps past the row, so the start never reaches its up file; any other fifo goes to the real mkfifo. The sleep carries the row tag for the afterEach sweep.
  const writeStalledMkfifo = (): string => {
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
    spawned = true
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
  it.skipIf(!bashAvailable)('ends a bounded step at its own exit when its pid still answers after it has exited', () => {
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
        'cap_bounded echo first',
        'echo "returned: ticks=$TICKS"',
        'cap_reaper_end',
        '',
      ].join('\n'),
    )
    const out = openSync(file('driver.out'), 'w')
    const r = spawnSyncOwned(GIT_BASH, [slash(file('bounded-reuse.sh'))], { env: { ...process.env, DRIVER_DIR: slash(dir), DRIVER_ROOT: slash(REPO), TMPDIR: slash(file('tmp')) }, stdio: ['ignore', out, out], timeout: SPAWN_TIMEOUT_MS, traceDir: dir })
    closeSync(out)
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(r.status, said).toBe(0)
    expect(said).toContain('returned: ticks=')
    expect(said, 'the wait ran on to its 40-turn stop, so the reused pid held it').not.toContain('trace:')
  })

  // A tick of the cap's loop waits one second whether or not its fifo opens: a read that returns at once would spin the loop until the hard stop. The sleep stand-in logs each second it is asked for, so the count is an event, not a clock.
  const runTicks = (failFifo: boolean, ticks: number): number => {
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
      `cap_run_stoppable "$D" "$D/second.out" sleep 20.${tag}`,
      'echo "second: rc=$? stopped_at=$STOP_AT"',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the second step ran to its own end, so the first call\'s end marker ended the wait').toContain('second: rc=125 stopped_at=3')
  })

  // A step whose subshell is ended by a signal before it writes its end marker still ends the wait, with the status of the signal.
  it.skipIf(!bashAvailable)('a step killed before it writes its end marker ends the wait', () => {
    runDriver([
      'HARD_FLAG="$D/hard-unused"',
      'TICKS=0',
      'cap_tick() { TICKS=$((TICKS + 1)); kill -KILL "${PIDS[${#PIDS[@]}-1]}" 2>/dev/null || true; }',
      `cap_run_stoppable "$D" "$D/signalled.out" sleep 20.${tag}`,
      'echo "signalled: rc=$? ticks=$TICKS"',
    ])
    const said = readFileSync(file('driver.out'), 'utf8')
    expect(said, 'the wait did not end after the step was killed').toContain('signalled: rc=137')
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
    writeFileSync(file('second.sh'), [`echo "second: started" >>"${slash(file('second.trace'))}"`, 'sleep 120', ''].join('\n'))
    writeFileSync(file('hang.sh'), [`bash "${slash(file('second.sh'))}"`, ''].join('\n'))
    const needle = slash(file('second.sh'))
    let failure: string
    try {
      // The row's own short timeout; the trace line is written at once, so 15 s leaves room for two bash starts on a loaded host.
      spawnSyncOwned(GIT_BASH, [slash(file('hang.sh'))], { stdio: 'ignore', timeout: 15_000, traceDir: dir })
      failure = 'the run did not time out'
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err)
    }
    try {
      expect(failure, 'the timed-out run did not name its surviving script').toMatch(/second\.sh/)
      expect(failure, 'the timed-out run did not carry a line of its trace file').toMatch(/second: started/)
      expect(processesCarrying(needle), 'the second bash outlived the timed-out run').toEqual([])
    } finally {
      killAllIfCommandLine(processesCarrying(needle), (c) => c.includes(needle), { tree: true })
    }
  })

  // With returnOnTimeout the timed-out run comes back as a result, not a throw, and only once the grandchild it started is ended. The grandchild's trace line proves it started, so a pass cannot come from a run that never spawned it.
  it.skipIf(!bashAvailable)('returns a timed-out result with its grandchild ended when returnOnTimeout is set', () => {
    writeFileSync(file('grand.sh'), [`echo "grand: started" >>"${slash(file('grand.trace'))}"`, 'sleep 120', ''].join('\n'))
    writeFileSync(file('parent.sh'), [`bash "${slash(file('grand.sh'))}"`, ''].join('\n'))
    const needle = slash(file('grand.sh'))
    try {
      const r = spawnSyncOwned(GIT_BASH, [slash(file('parent.sh'))], { stdio: 'ignore', timeout: 15_000, traceDir: dir, returnOnTimeout: true })
      expect((r.error as NodeJS.ErrnoException | undefined)?.code, 'the timed-out run did not return its ETIMEDOUT result').toBe('ETIMEDOUT')
      expect(readFileSync(file('grand.trace'), 'utf8'), 'the grandchild never started, so the row proves nothing').toMatch(/grand: started/)
      expect(processesCarrying(needle), 'the grandchild outlived the timed-out run').toEqual([])
    } finally {
      killAllIfCommandLine(processesCarrying(needle), (c) => c.includes(needle), { tree: true })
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

// Non-vacuity first: a canary carrying this run's tag must show in the listing, or the check for leftovers below passes for nothing; then no process carrying the tag may remain.
afterAll(() => {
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
