/** The pre-push hard stop's pure pieces: the stop value read from the environment (scripts/prepush-budget.mjs), the planned files a stopped leg did not finish (scripts/prepush-failed.mjs unfinishedFiles), and the owed record written beside the failed-store. The shell side runs for real below: the watchdog and kill_tree sourced alone, and the whole hook over stub legs. */
import path from 'node:path'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HARD_STOP_DEFAULT_S, HARD_STOP_MAX_S, HOOK_LIMIT_S, STARTUP_RESERVE_S, STOP_CLEANUP_S, TERM_WAIT_S, hardStopOf, postStopOf, stopCleanupOf, termWaitOf } from '../scripts/prepush-budget.mjs'
import { unfinishedFiles, writeOwed } from '../scripts/prepush-failed.mjs'
import { killIfCommandLine, tiedToHandles } from './helpers/kill_if_command_line.js'
import { SPAWN_TIMEOUT_MS, RUN_TAG, runBashScript, GIT_BASH, HOOK_BASH_HAS_ASSOC, CAP_SCRIPT, slash, SHIPPED_REAP_GRACE_S, SHIPPED_KILL_WIN_S, endRecordedTrees, SPAWN_SLACK_S, TAIL_BOUND_S, dir, stubs, hookRow, planningNode, planningState, type PlanStop, runHook, goneWithin, useHookRows, useSmokeCanary } from './helpers/prepush_hook_rows.js'

it('the script ships a 30 s cleanup grace', () => {
  expect(SHIPPED_REAP_GRACE_S).toBe(30)
  expect(SHIPPED_KILL_WIN_S).toBe(5)
})

describe('pre-push hard stop value', () => {
  it('defaults to the hook limit less the held-back share', () => {
    expect(hardStopOf({})).toEqual({ seconds: 540, source: 'default' })
    expect(HARD_STOP_DEFAULT_S).toBe(540)
  })

  it('takes a positive whole number from PREPUSH_HARD_STOP_S', () => {
    expect(hardStopOf({ PREPUSH_HARD_STOP_S: '5' })).toEqual({ seconds: 5, source: 'PREPUSH_HARD_STOP_S=5' })
  })

  it('clamps a value above the default to the default, since the variable may only lower the stop, and says so', () => {
    expect(HARD_STOP_MAX_S).toBe(HARD_STOP_DEFAULT_S)
    expect(hardStopOf({ PREPUSH_HARD_STOP_S: '9999' }).seconds).toBe(HARD_STOP_DEFAULT_S)
    expect(hardStopOf({ PREPUSH_HARD_STOP_S: '9999' }).source).toContain('capped at')
  })

  it.each([300, 539, 540, 541, 570, 590, 600])('PREPUSH_HARD_STOP_S=%i is kept when it lowers the stop or equals the default, clamped when above, and keeps stop + term + post + cleanup + startup reserve within the hook limit', (raw) => {
    const stop = hardStopOf({ PREPUSH_HARD_STOP_S: String(raw) })
    const sum = stop.seconds + TERM_WAIT_S + postStopOf(stop.seconds, {}).seconds + STOP_CLEANUP_S + STARTUP_RESERVE_S
    expect(stop.seconds).toBeLessThanOrEqual(HARD_STOP_DEFAULT_S)
    expect(sum, `stop ${raw} gave ${stop.seconds} and a tail summing to ${sum}`).toBeLessThanOrEqual(HOOK_LIMIT_S)
    expect(stop.seconds).toBe(Math.min(raw, HARD_STOP_DEFAULT_S))
    if (raw > HARD_STOP_MAX_S) expect(stop.source).toContain('capped at')
    else expect(stop.source).not.toContain('capped at')
  })

  it.each(['0', 'abc', '-3', '2.5', '1e3'])('ignores %s and says so', (raw) => {
    const h = hardStopOf({ PREPUSH_HARD_STOP_S: raw })
    expect(h.seconds).toBe(540)
    expect(h.source).toContain('is not a positive whole number, ignored')
  })
})

describe('unfinishedFiles', () => {
  const plan = 'tests/a.test.ts\ntests/b.test.ts\ntests/c.test.ts\ntests/d.test.ts\n'

  it('returns the planned files with no result line, in plan order', () => {
    const log = [' ✓ tests/a.test.ts (3 tests) 120ms', ' ❯ tests/c.test.ts (2 tests | 1 failed) 90ms', ''].join('\n')
    expect(unfinishedFiles(plan, log)).toEqual(['tests/b.test.ts', 'tests/d.test.ts'])
  })

  it('treats a failing file with a FAIL line and no timing line as finished', () => {
    const log = [' FAIL  tests/b.test.ts > suite > case', ' ✓ tests/a.test.ts (1 test) 5ms'].join('\n')
    expect(unfinishedFiles(plan, log)).toEqual(['tests/c.test.ts', 'tests/d.test.ts'])
  })

  it('owes the whole plan when the log is empty', () => {
    expect(unfinishedFiles(plan, '')).toHaveLength(4)
  })

  it('does not treat a longer file name as the planned one', () => {
    const log = ' ✓ tests/a.test.tsx (1 test) 5ms'
    expect(unfinishedFiles('tests/a.test.ts\n', log)).toEqual(['tests/a.test.ts'])
  })
})

describe('writeOwed', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-owed-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('writes owed-<leg>.txt beside the store, one file per line', () => {
    const store = path.join(dir, 'token-goat-prepush', 'last-failed.json')
    const file = writeOwed(store, 'win', ['tests/b.test.ts', 'tests/d.test.ts'])
    expect(file).toBe(path.join(dir, 'token-goat-prepush', 'owed-win.txt'))
    expect(readFileSync(file, 'utf8')).toBe('tests/b.test.ts\ntests/d.test.ts\n')
  })

  it('refuses a leg name that is not a plain word, so it cannot leave the store directory', () => {
    expect(() => writeOwed(path.join(dir, 'last-failed.json'), '../win', ['tests/a.test.ts'])).toThrow(/not a plain word/)
  })
})

describe('cap_run_stoppable', () => {
  const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-cap-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Runs one bash script that sources the cap, then prints the status of cap_run_stoppable. The flag appears once the step has written step.started, if it does.
  const runCap = (stepArgs: string): { stdout: string; stderr: string } => {
    const flag = slash(path.join(dir, 'hard-stop.flag'))
    const script = path.join(dir, 'run.sh')
    writeFileSync(
      script,
      [
        `echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"${slash(path.join(dir, 'bash.pid'))}"`,
        `source "${slash(CAP_SCRIPT)}"`,
        `HARD_FLAG="${flag}"`,
        'PIDS=()',
        // The stop comes once the step has said it is running (an event), never after a delay the step could outlast.
        `(n=0; until [ -e "${slash(path.join(dir, 'step.started'))}" ] || [ "$n" -ge 300 ]; do sleep 0.2; n=$((n + 1)); done; [ -e "${slash(path.join(dir, 'step.started'))}" ] && : > "${flag}") &`,
        'WATCH=$!',
        `cap_run_stoppable "${slash(dir)}" "${slash(path.join(dir, 'out.txt'))}" ${stepArgs}`,
        'echo "rc=$?"',
        'kill "$WATCH" 2>/dev/null || true',
      ].join('\n') + '\n',
    )
    const r = runBashScript(script, dir)
    return { stdout: r.stdout, stderr: r.stderr }
  }

  // The cap may return the stop before the cleanup process has ended the step's tree, and Windows will not remove a directory a live process holds as its working directory, so each recorded pid is waited on (an OS exit event, bounded by the shipped grace) and any still alive is ended here.
  const stepsStillRunning = (): number[] => {
    if (process.platform !== 'win32' || !existsSync(path.join(dir, 'step.pid'))) return []
    const pids = readFileSync(path.join(dir, 'step.pid'), 'utf8').trim().split(/\s+/).map(Number)
    const boundMs = SHIPPED_REAP_GRACE_S * 1000
    const alive = pids.filter((pid) => {
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and -not $p.WaitForExit(${boundMs})) { 'alive' }`], { encoding: 'utf8', timeout: boundMs + 30_000 })
      return r.stdout.trim() === 'alive'
    })
    for (const pid of alive) killIfCommandLine(pid, (commandLine) => commandLine.includes(path.basename(dir)), { tree: true })
    return alive
  }

  it.skipIf(!bashAvailable)('ends a step still running at the stop and returns the stop status', () => {
    // The step records its pid and its parent's, then stays alive until something ends it; it has no end of its own to race the stop.
    let stillRunning: number[]
    try {
      const r = runCap(`"${slash(process.execPath)}" -e "require('fs').writeFileSync('${slash(path.join(dir, 'step.pid'))}', process.pid + ' ' + process.ppid); require('fs').writeFileSync('${slash(path.join(dir, 'step.started'))}', '1'); setInterval(() => {}, 1000)"`)
      expect(r.stdout).toContain('rc=125')
    } finally {
      // Reaped even when the assertion above throws, so a failed run never leaves the step alive.
      stillRunning = stepsStillRunning()
    }
    expect(stillRunning).toEqual([])
  })

  it.skipIf(!bashAvailable)('returns a finished step its own status', () => {
    const r = runCap(`"${slash(process.execPath)}" -e "process.exit(3)"`)
    expect(r.stdout).toContain('rc=3')
  })
})

describe('postStopOf', () => {
  it('gives the stopped legs what is left of the hook limit after the stop, less the TERM wait and the cleanup', () => {
    expect(postStopOf(HARD_STOP_DEFAULT_S, {})).toEqual({ seconds: 20, source: 'default' })
    expect(HARD_STOP_DEFAULT_S + postStopOf(HARD_STOP_DEFAULT_S, {}).seconds + TERM_WAIT_S + STOP_CLEANUP_S + STARTUP_RESERVE_S).toBe(HOOK_LIMIT_S)
  })

  it('takes a shorter positive whole number from PREPUSH_POST_STOP_S', () => {
    expect(postStopOf(540, { PREPUSH_POST_STOP_S: '2' }).seconds).toBe(2)
  })

  it('caps PREPUSH_POST_STOP_S at what is left of the hook limit', () => {
    expect(postStopOf(540, { PREPUSH_POST_STOP_S: '999' }).seconds).toBe(20)
  })

  it.each(['0', 'x', '1.5'])('ignores %s and says so', (raw) => {
    const p = postStopOf(540, { PREPUSH_POST_STOP_S: raw })
    expect(p.seconds).toBe(20)
    expect(p.source).toContain('is not a positive whole number, ignored')
  })
})

describe('the stop budget sums to within the hook limit', () => {
  it('holds for every hard stop the budget does not cap', () => {
    for (let stop = 1; stop <= HARD_STOP_MAX_S; stop++) {
      expect(stop + postStopOf(stop, {}).seconds + TERM_WAIT_S + STOP_CLEANUP_S + STARTUP_RESERVE_S).toBeLessThanOrEqual(HOOK_LIMIT_S)
    }
  })

  it('is what the shell reads at hook start: stop, limit, post-stop, TERM wait, cleanup, source', () => {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PREPUSH_')) env[k] = v
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/prepush-budget.mjs', import.meta.url)), 'hard-stop'], { env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
    const [stop, limit, post, term, cleanup] = r.stdout.trim().split(' ').map(Number)
    expect([stop, limit, post, term, cleanup]).toEqual([HARD_STOP_DEFAULT_S, HOOK_LIMIT_S, 20, TERM_WAIT_S, STOP_CLEANUP_S])
    expect((stop ?? 0) + (post ?? 0) + (term ?? 0) + (cleanup ?? 0) + STARTUP_RESERVE_S).toBeLessThanOrEqual(HOOK_LIMIT_S)
  })
})

// The two test-only waits, PREPUSH_TERM_WAIT_S and PREPUSH_STOP_CLEANUP_S, may only lower the shipped TERM and cleanup: the shipped values are pinned here, and a larger, zero, negative, fractional or non-numeric value falls back to the shipped one.
describe('the stop waits the hook reads from scripts/prepush-budget.mjs', () => {
  it('keeps the shipped TERM and cleanup waits when the knobs are unset', () => {
    expect(termWaitOf({}).seconds).toBe(10)
    expect(stopCleanupOf({}).seconds).toBe(20)
    expect(termWaitOf({}).seconds).toBe(TERM_WAIT_S)
    expect(stopCleanupOf({}).seconds).toBe(STOP_CLEANUP_S)
  })

  it('lowers each wait to the value its knob names', () => {
    expect(termWaitOf({ PREPUSH_TERM_WAIT_S: '3' }).seconds).toBe(3)
    expect(stopCleanupOf({ PREPUSH_STOP_CLEANUP_S: '8' }).seconds).toBe(8)
  })

  it('never raises a wait above its shipped value', () => {
    expect(termWaitOf({ PREPUSH_TERM_WAIT_S: '99' }).seconds).toBe(10)
    expect(stopCleanupOf({ PREPUSH_STOP_CLEANUP_S: '999' }).seconds).toBe(20)
  })

  it.each(['0', '-3', '2.5', 'abc', ' 3', '3s'])('ignores the value %s as a wait', (raw) => {
    expect(termWaitOf({ PREPUSH_TERM_WAIT_S: raw }).seconds).toBe(10)
    expect(stopCleanupOf({ PREPUSH_STOP_CLEANUP_S: raw }).seconds).toBe(20)
  })
})

// cap_proc_is decides whether a process the hook recorded is still that process: a live pid whose recorded winpid /proc cannot report now is not proven, so the check fails closed.
describe('cap_proc_is, sourced alone', () => {
  const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-proc-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Runs a bash script under the hook's own `set -euo pipefail` that sources the cap, then the given lines; returns its output.
  const runCap = (lines: string[]): string => {
    const script = path.join(dir, 'run.sh')
    writeFileSync(script, ['set -euo pipefail', `source "${slash(CAP_SCRIPT)}"`, ...lines].join('\n') + '\n')
    const r = runBashScript(script, dir)
    return `${r.stdout ?? ''}${r.stderr ?? ''}`
  }

  // The pid answers (kill is stubbed live) but the winpid recorded for it cannot be read now: the process is not proven, so the check is false.
  it.skipIf(!bashAvailable)('fails closed when the recorded winpid cannot be read, though the pid answers', () => {
    expect(runCap(['kill() { return 0; }', 'if cap_proc_is 999999 4242; then echo unreadable=alive; else echo unreadable=gone; fi'])).toContain('unreadable=gone')
  })

  // A live pid with no winpid recorded (Linux and macOS record none) is judged by liveness alone.
  it.skipIf(!bashAvailable)('judges a live pid by liveness alone when no winpid was recorded', () => {
    expect(runCap(['if cap_proc_is "$$"; then echo norecord=alive; else echo norecord=gone; fi'])).toContain('norecord=alive')
  })

  // Windows only: the live shell's own recorded winpid matches, and a different recorded winpid means another process.
  it.skipIf(process.platform !== 'win32' || !bashAvailable)('accepts the live process whose recorded winpid matches, and rejects a reused one', () => {
    const out = runCap(['w=$(<"/proc/$$/winpid")', 'if cap_proc_is "$$" "$w"; then echo match=alive; else echo match=gone; fi', 'if cap_proc_is "$$" 1; then echo reused=alive; else echo reused=gone; fi'])
    expect(out).toContain('match=alive')
    expect(out).toContain('reused=gone')
  })
})

describe('the identity chokepoint, sourced alone', () => {
  const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-identity-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Runs a bash script under the hook's own `set -euo pipefail`: it sources the cap first because the cap header resets REAP_DIR, then sets REAP_DIR and runs the lines.
  const runIdentity = (lines: string[]): string => {
    const script = path.join(dir, 'run.sh')
    writeFileSync(script, ['set -euo pipefail', `source "${slash(CAP_SCRIPT)}"`, `REAP_DIR="${slash(dir)}"`, ...lines].join('\n') + '\n')
    const r = runBashScript(script, dir)
    return `${r.stdout ?? ''}${r.stderr ?? ''}`
  }

  // A reused pid is a live process whose recorded start time is another: cap_signal leaves it alone and still signals the pid whose start time matches.
  it.skipIf(!bashAvailable)('a reused pid is never signaled, and the pid it still proves is', () => {
    const mismatch = slash(path.join(dir, 'mismatch.mark'))
    const match = slash(path.join(dir, 'match.mark'))
    const mismatchReady = slash(path.join(dir, 'mismatch.ready'))
    const matchReady = slash(path.join(dir, 'match.ready'))
    const out = runIdentity([
      'S= T=',
      `trap 'kill "$S" "$T" 2>/dev/null || true' EXIT`,
      'wait_ready() { local i; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [[ -e "$1" ]] && return 0; sleep 0.1; done; return 1; }',
      `(trap 'kill $! 2>/dev/null; echo signaled >"${mismatch}"; exit 0' TERM; echo armed >"${mismatchReady}"; sleep 25 & wait $!) & S=$!`,
      `wait_ready "${mismatchReady}" || true`,
      `if [[ -e "${mismatchReady}" ]]; then echo mismatch=armed; else echo mismatch=unarmed; fi`,
      'cap_record_start "$S" 1',
      'cap_signal TERM "$S"',
      'sleep 1',
      `if [[ -e "${mismatch}" ]]; then echo mismatch=signaled; else echo mismatch=untouched; fi`,
      `(trap 'kill $! 2>/dev/null; echo signaled >"${match}"; exit 0' TERM; echo armed >"${matchReady}"; sleep 25 & wait $!) & T=$!`,
      `wait_ready "${matchReady}" || true`,
      `if [[ -e "${matchReady}" ]]; then echo match=armed; else echo match=unarmed; fi`,
      'cap_record_start "$T"',
      'cap_signal TERM "$T"',
      'sleep 1',
      `if [[ -e "${match}" ]]; then echo match=signaled; else echo match=untouched; fi`,
    ])
    expect(out).toContain('mismatch=armed')
    expect(out).toContain('mismatch=untouched')
    expect(out).toContain('match=armed')
    expect(out).toContain('match=signaled')
  })

  // A launched pid is its fork until it execs, and its start time and winpid change at the exec: its identity is read only once the settle window has passed, so the leg is signaled rather than refused as a reused pid.
  it.skipIf(!bashAvailable)('a launched leg is signaled once its exec has settled', () => {
    const out = runIdentity([
      'S=',
      `trap 'kill "$S" 2>/dev/null || true' EXIT`,
      `"$BASH" -c 'exec sleep 25' & S=$!`,
      'cap_record_start "$S"',
      'sleep 6',
      'cap_signal TERM "$S"',
      'sleep 1',
      'if kill -0 "$S" 2>/dev/null; then echo leg=alive; else echo leg=ended; fi',
    ])
    expect(out).toContain('leg=ended')
  }, 30_000)
})

describe('the watchdog and kill_tree, sourced alone', () => {
  const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-prepush-watch-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // Runs a bash script under the hook's own `set -euo pipefail` that sources the cap, then the given lines.
  const runScript = (lines: string[]): { status: number | null; out: string } => {
    const script = path.join(dir, 'run.sh')
    writeFileSync(script, ['set -euo pipefail', `source "${slash(CAP_SCRIPT)}"`, ...lines].join('\n') + '\n')
    const r = runBashScript(script, dir)
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
  }

  // The watchdog on its real clock with no legs: the flag holds the hook-clock second it fired at, which must be the stop within one tick.
  it.skipIf(!bashAvailable)('writes the stop flag within 2 s of the configured stop', () => {
    const flag = slash(path.join(dir, 'hard-stop.flag'))
    const r = runScript(['cap_tick_open', 'SECONDS=0', `cap_watch "$$" 4 "${flag}" &`, 'wait $!', `echo "flag=$(cat "${flag}")"`])
    const m = /flag=(\d+)/.exec(r.out)
    expect(m, r.out).not.toBeNull()
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(4)
    expect(Number(m?.[1])).toBeLessThanOrEqual(4 + 2)
  })

  // An unreadable hook start (no /proc identity) falls back to liveness, so the stop flag is still written while the hook lives.
  it.skipIf(!bashAvailable)('writes the stop flag while the hook lives, when its start time is unreadable', () => {
    const flag = slash(path.join(dir, 'hard-stop.flag'))
    const r = runScript([
      'proc_id() { ST=""; SS=""; }',
      'sleep 20 & HOOK=$!',
      `trap 'kill "$HOOK" 2>/dev/null || true' EXIT`,
      'cap_tick_open',
      'SECONDS=0',
      `cap_watch "$HOOK" 2 "${flag}"`,
      `if [[ -e "${flag}" ]]; then echo flag=written; else echo flag=missing; fi`,
    ])
    expect(r.out).toContain('flag=written')
    expect(r.status, r.out).toBe(0)
  })

  // An unreadable hook start with the hook already gone writes the stop flag at once (fail closed), rather than skipping it.
  it.skipIf(!bashAvailable)('writes the stop flag at once when the hook is gone and its start time is unreadable', () => {
    const flag = slash(path.join(dir, 'hard-stop.flag'))
    const r = runScript([
      'proc_id() { ST=""; SS=""; }',
      'true & HOOK=$!',
      'wait "$HOOK"',
      'cap_tick_open',
      'SECONDS=0',
      `( cap_watch "$HOOK" 30 "${flag}" ); echo "watch=$?"`,
      `if [[ -e "${flag}" ]]; then echo "flag=written at=$(cat "${flag}")"; else echo flag=missing; fi`,
    ])
    expect(r.out).toContain('watch=0')
    expect(r.out).toContain('flag=written')
    expect(Number(/at=(\d+)/.exec(r.out)?.[1])).toBeLessThan(30)
    expect(r.status, r.out).toBe(0)
  })

  // kill_tree reads the root's winpid with a builtin read; a recorded root must reach taskkill (proving the identity gate passed) and the hook must go on.
  it.skipIf(process.platform !== 'win32' || !bashAvailable)('kill_tree walks a recorded root to taskkill and goes on', () => {
    const log = slash(path.join(dir, 'taskkill.log'))
    const r = runScript([`REAP_DIR="${slash(dir)}"`, 'cap_record_start "$$"', `taskkill() { echo "taskkill called $*" >"${log}"; }`, 'kill_tree "$$"', 'echo "after kill_tree"'])
    expect(r.out).toContain('after kill_tree')
    expect(existsSync(log), r.out).toBe(true)
    expect(r.status, r.out).toBe(0)
  })

  // kill_tree goes on when a leg left no readable winpid: the builtin read in winpid_of is refused, and no taskkill runs. winpid_of silences the read's stderr, so the refusal is recorded as a flag file.
  it.skipIf(process.platform !== 'win32' || !bashAvailable)('kill_tree goes on when a leg left no readable winpid', () => {
    const refused = slash(path.join(dir, 'winpid-refused.flag'))
    const r = runScript([`REAP_DIR="${slash(dir)}"`, 'cap_record_start "$$"', 'read() { if [[ "${FUNCNAME[1]-}" == winpid_of ]]; then : >"' + refused + '"; return 1; fi; builtin read "$@"; }', 'taskkill() { echo "taskkill called $*"; }', 'kill_tree "$$"', 'echo "after kill_tree"'])
    expect(existsSync(refused), r.out).toBe(true)
    expect(r.out).toContain('after kill_tree')
    expect(r.out).not.toContain('taskkill called')
    expect(r.status, r.out).toBe(0)
  })
})

// Regression: a pid a stub recorded goes stale (Windows hands a freed pid to the next process it starts, and a forked bash that execs changes its winpid), and the afterEach cleanup ended whatever bash then held the number, another session's bash included; a run of this file ended silently right after the hook-killed-outright row that way.
describe('the cleanup of recorded stub pids', () => {
  const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
  // A killed child stays a zombie until this process reaps it, and the reap is an event this synchronous wait never lets run, so kill(pid, 0) still succeeds on it: a process in state Z is gone for this purpose (field 3 of /proc/<pid>/stat on Linux, `ps -o stat=` on macOS).
  const isZombie = (pid: number): boolean => {
    if (process.platform === 'win32') return false
    const statFile = `/proc/${pid}/stat`
    if (existsSync(statFile)) {
      try {
        return /^\d+ \(.*\) [ZX]/s.test(readFileSync(statFile, 'utf8'))
      } catch {
        return true
      }
    }
    return spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z')
  }
  const gone = (child: ChildProcess): boolean => {
    for (let i = 0; i < 25 && child.exitCode === null; i++) {
      try {
        process.kill(child.pid ?? 0, 0)
      } catch {
        return true
      }
      if (isZombie(child.pid ?? 0)) return true
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    }
    return child.exitCode !== null
  }
  const withBash = (script: string, body: (child: ChildProcess, dir: string) => void): void => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tg-recorded-pids-'))
    const child = spawn(GIT_BASH, ['-c', script.replace('@TAG@', path.basename(dir)), RUN_TAG], { stdio: ['pipe', 'ignore', 'ignore'] })
    child.stdin?.on('error', () => undefined)
    try {
      writeFileSync(path.join(dir, 'leg.pid'), String(child.pid))
      body(child, dir)
    } finally {
      child.stdin?.end()
      // The tree first: on Windows child.kill() ends only the launcher bash and orphans the bash it started, which then outlived the file by up to its 60 s read (seen as a leftover by the afterAll check).
      if (process.platform === 'win32' && child.pid) killIfCommandLine(child.pid, (c) => c.includes(RUN_TAG), { tree: true, tied: tiedToHandles([child]) })
      child.kill()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it.skipIf(!bashAvailable)('leaves a bash that is not under the row directory alone', () => {
    withBash('read -t 60 _', (child, dir) => {
      endRecordedTrees([path.join(dir, 'leg.pid')], dir)
      expect(gone(child), 'a bash that is not under the row directory was ended by the recorded-pid cleanup').toBe(false)
    })
  })

  it.skipIf(!bashAvailable)('ends a bash under the row directory', () => {
    withBash(': @TAG@; read -t 60 _', (child, dir) => {
      endRecordedTrees([path.join(dir, 'leg.pid')], dir, [child])
      expect(gone(child), 'a bash under the row directory was left running by the recorded-pid cleanup').toBe(true)
    })
  })
})

// The hook's own stop path, run for real: a temp copy of .lefthook-scripts and scripts, with the four leg scripts replaced by stubs that sleep for a set time and record their pid. The seam is the copy; nothing in the hook is stubbed but the legs.
describe('the hard stop ends the legs of a real hook run', () => {
  useHookRows()

  // Only where GIT_BASH is older than 4.0: the rows below are skipped there, and this row pins the reason (the hook's `declare -A` is refused). CAPTURE: the `invalid option` text is from the macOS CI log of run 43028369623, job 130548734108.
  it.skipIf(HOOK_BASH_HAS_ASSOC)('the bash on this host has no associative arrays, which the hook declares at its top', () => {
    const r = spawnSync(GIT_BASH, ['-c', 'declare -A probe', RUN_TAG], { encoding: 'utf8' })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('invalid option')
  })

  hookRow('a run with no leg past the stop passes, prints no stop notice and ends with the legs line', () => {
    const r = runHook({})
    expect(r.timedOut, r.out).toBe(false)
    expect(r.status, r.out).toBe(0)
    expect(r.out).not.toContain('stopped the')
    // The legs line is the hook's last output, so its total= covers every step; only bash start-up and exit lie outside that clock.
    const lines = r.out.trimEnd().split('\n')
    const m = /^pre-push: legs: .* total=(\d+)s$/.exec(lines[lines.length - 1] ?? '')
    expect(m, r.out).not.toBeNull()
    expect(r.elapsedS - Number(m?.[1])).toBeLessThan(SPAWN_SLACK_S)
  })

  // A WSL leg that skips before its probe exits 0, so a passing push must print the reason; otherwise it reads as a run that probed.
  hookRow('a passing WSL leg that skipped before its probe prints the skip reason and the push passes', () => {
    const r = runHook({ TG_PREPUSH_WSL: '1', STUB_WSL_SKIP: 'wsl-test: WSL distro Ubuntu not available, skipping' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.status, r.out).toBe(0)
    expect(r.out.split('\n')).toContain('wsl-test: WSL distro Ubuntu not available, skipping')
  })

  hookRow('a passing WSL leg that left the native tests out prints the warning and the notice, and nothing else it logged', () => {
    // FORMAT-DERIVED: the two lines wsl-test.sh echoes when provision_rust fails, plus one of its other lines that must stay out of the output.
    const logged = ['wsl-test: running npm test in /tmp/x', 'wsl-test: WARNING: rust toolchain unavailable in WSL: no network', 'wsl-test: the native hook client tests are NOT run on this push'].join('\n')
    const r = runHook({ TG_PREPUSH_WSL: '1', STUB_WSL_SKIP: logged })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.status, r.out).toBe(0)
    const lines = r.out.split('\n')
    expect(lines).toContain('wsl-test: WARNING: rust toolchain unavailable in WSL: no network')
    expect(lines).toContain('wsl-test: the native hook client tests are NOT run on this push')
    expect(lines).not.toContain('wsl-test: running npm test in /tmp/x')
  })

  // The EXIT trap fires from the start-up failure before the budget variables are read, so it must not trip set -u after the notice.
  hookRow('a cleanup process that exits before it is up fails the push with its notice last and no unbound variable', () => {
    writeFileSync(path.join(dir, '.lefthook-scripts', 'prepush-reaper.sh'), '#!/usr/bin/env bash\nexit 3\n')
    const r = runHook({})
    expect(r.timedOut, r.out).toBe(false)
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('the cleanup process exited before it started')
    expect(r.out, 'the exit trap read an unset variable').not.toContain('unbound variable')
    const pushLines = r.out.trimEnd().split('\n').filter((l) => l.startsWith('pre-push:'))
    expect(pushLines[pushLines.length - 1], r.out).toContain('exited before it started')
  })

  // A cleanup process that is alive but slow to say it is up (an overloaded host) is the start-up the hard stop bounds: no leg starts, the push fails by name, and the hook returns within the stop plus its tail.
  hookRow('a cleanup process that never says it is up fails the push at the hard stop with no leg started', () => {
    const marker = path.join(dir, 'slow-reaper.pid')
    writeFileSync(path.join(dir, '.lefthook-scripts', 'prepush-reaper.sh'), `#!/usr/bin/env bash\necho "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"${slash(marker)}"\nexec sleep 300.${RUN_TAG}\n`)
    const r = runHook({ PREPUSH_HARD_STOP_S: '8' })
    // The hook ends the stub on its way out; the wait is bounded at 5 s, and a survivor is ended here after it so the row fails by name.
    const stub = Number(readFileSync(marker, 'utf8').trim())
    const stubGone = goneWithin(stub, 5)
    if (!stubGone) endRecordedTrees([marker], dir)
    expect(stubGone, `the slow cleanup process ${stub} outlived the hook`).toBe(true)
    expect(r.timedOut, r.out).toBe(false)
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('the cleanup process was not up by the 8s hard-stop budget')
    expect(readdirSync(stubs), 'a leg started although nothing could end it').toEqual([])
  })

  // A hook still starting when the spawn timeout ends it leaves its tree behind; the row ends that tree, so the directory can be removed and nothing outlives the row.
  hookRow('a hook the spawn timeout ended leaves no process holding its directory', () => {
    const marker = path.join(dir, 'slow-reaper.pid')
    writeFileSync(path.join(dir, '.lefthook-scripts', 'prepush-reaper.sh'), `#!/usr/bin/env bash\necho "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"${slash(marker)}"\nexec sleep 300.${RUN_TAG}\n`)
    const r = runHook({}, 8000)
    expect(r.timedOut, 'the hook returned before the spawn timeout, so it was not still starting').toBe(true)
    const tag = path.basename(dir)
    const q = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' -and $_.ProcessId -ne $PID }).ProcessId`], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
    expect((q.stdout ?? '').trim(), 'processes naming the row directory outlived the ended hook').toBe('')
  }, true)

  // The scan stub writes its done marker last; the firing stub waits for the three markers, so the stop comes after each leg ends. A stopped Windows suite was never verified, so the push fails, as a stopped lint, typecheck or secret scan does.
  hookRow('a stopped test leg is ended at the stop, and the push fails', () => {
    writeFileSync(path.join(dir, '.lefthook-scripts', 'secrets-push.sh'), '#!/usr/bin/env bash\n: >"$STUB_DIR/secrets.done"\n')
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TESTS_S: '60', STUB_AWAIT_DONE: 'typecheck ts-checks secrets' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain('stopped the win leg after')
    expect(r.out).toMatch(/win=aborted/)
    expect(r.status, r.out).toBe(1)
  })

  // A stop during the win leg's planning leaves the tests leg unrun: the push fails and names it.
  const WIN_STOPS: PlanStop[] = ['select', 'filter', 'select2', 'filter2']
  for (const stop of WIN_STOPS) {
    hookRow(`a hard stop while the win leg is planned (${stop}) fails the push`, () => {
      const r = runHook({ TG_PREPUSH_WSL: '0', ...planningNode(stop) })
      expect(r.timedOut, r.out).toBe(false)
      expect(planningState(), r.out).toBe('fired')
      expect(r.status, r.out).toBe(1)
      expect(r.out).toContain('the tests leg did not run')
    })
  }

  // The WSL leg's planning stop fails the push by name, as a stop before WSL starts does.
  hookRow('a hard stop while the WSL leg is planned fails the push', () => {
    const r = runHook({ TG_PREPUSH_WSL: '1', ...planningNode('wsl-select') })
    expect(r.timedOut, r.out).toBe(false)
    expect(planningState(), r.out).toBe('fired')
    expect(r.out).toContain('the wsl leg did not start')
    expect(r.status, r.out).toBe(1)
  })

  // The tests stub sets the hard-stop flag beside hard-stop.pid and exits 0, so the gate reads the stop as passed with no watchdog TERM: tests is not stopped and WSL is never started.
  hookRow('a WSL leg the hard stop kept from starting fails the push', () => {
    writeFileSync(
      path.join(dir, '.lefthook-scripts', 'run-test.sh'),
      ['#!/usr/bin/env bash', 'log_dir="$(dirname "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"', ': >"$log_dir/hard-stop.flag"', ''].join('\n'),
    )
    const r = runHook({ TG_PREPUSH_WSL: '1' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.out).toContain('the wsl-test leg did not start')
    expect(r.status, r.out).toBe(1)
  })
})

useSmokeCanary()
