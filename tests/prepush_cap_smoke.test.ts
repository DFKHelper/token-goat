/** The pre-push hard stop's pure pieces: the stop value read from the environment (scripts/prepush-budget.mjs), the planned files a stopped leg did not finish (scripts/prepush-failed.mjs unfinishedFiles), and the owed record written beside the failed-store. The shell side runs for real below: the watchdog and kill_tree sourced alone, and the whole hook over stub legs. */
import { type ChildProcess, type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HARD_STOP_DEFAULT_S, HARD_STOP_MAX_S, HOOK_LIMIT_S, STARTUP_RESERVE_S, STOP_CLEANUP_S, TERM_WAIT_S, hardStopOf, postStopOf, stopCleanupOf, termWaitOf } from '../scripts/prepush-budget.mjs'
import { unfinishedFiles, writeOwed } from '../scripts/prepush-failed.mjs'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { killAllIfCommandLine, killIfCommandLine, tiedToHandles } from './helpers/kill_if_command_line.js'
import { reaperRecordPid } from './helpers/reaper_record.js'
import { pause, processLinesCarrying, processesCarrying } from './helpers/process_listing.js'

// Bound on every spawned hook or bash run in this file; a run that reaches it is killed and fails the row.
const SPAWN_TIMEOUT_MS = 60_000
// One tag per run: the canary in the leftover check carries it, so the check proves the listing can see a process this run started.
const RUN_TAG = String(100_000_000 + Math.floor(Math.random() * 900_000_000))
// Runs one bash script under the spawn bound. spawnSyncOwned ends every process the run started when the bound ends it (a timed-out run keeps its result only once the tree is verified ended); the run's pid file is ended too, but only when the helper throws, since a result it returns has nothing left to end.
function runBashScript(script: string, owner: string): SpawnSyncReturns<string> {
  try {
    return spawnSyncOwned(GIT_BASH, [slash(script), RUN_TAG], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: owner, returnOnTimeout: true })
  } catch (err) {
    endRecordedTrees([path.join(owner, 'bash.pid')], owner)
    throw err
  }
}
// True while the process that started this test worker (the vitest runner) answers a signal-0 probe.
const runnerAlive = (): boolean => {
  try {
    process.kill(process.ppid, 0)
    return true
  } catch {
    return false
  }
}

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

// Git Bash on Windows: a bare `bash` may be WSL's, so the Windows path is spelled out.
const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
// Whether GIT_BASH has associative arrays, which run-all-checks.sh declares at its top (`declare -A`): macOS ships bash 3.2, where the hook stops on that line. Windows names Git Bash directly.
const HOOK_BASH_HAS_ASSOC = process.platform === 'win32' || spawnSync(GIT_BASH, ['-c', 'declare -A probe', RUN_TAG], { encoding: 'utf8' }).status === 0
const CAP_SCRIPT = fileURLToPath(new URL('../.lefthook-scripts/prepush-cap.sh', import.meta.url))
const slash = (p: string): string => p.replace(/\\/g, '/')
// The grace the script ships, read from it so a change to the constant cannot pass unnoticed; the test below pins it.
const SHIPPED_REAP_GRACE_S = ((): number => {
  const n = Number(/^REAP_GRACE_S=(\d+)$/m.exec(readFileSync(CAP_SCRIPT, 'utf8'))?.[1])
  if (!Number.isInteger(n)) throw new Error('REAP_GRACE_S=<seconds> was not found in prepush-cap.sh')
  return n
})()
// The grace the rows run the hook with, passed as PREPUSH_REAP_GRACE_S: 8 s and not less, since the kill window is 5 s and a leg ended at the window's end must still fall inside the grace the rows assert. Every row bound reads this one value.
const REAP_GRACE_S = 8
it('the script ships a 30 s cleanup grace', () => {
  expect(SHIPPED_REAP_GRACE_S).toBe(30)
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
        `(until [ -e "${slash(path.join(dir, 'step.started'))}" ]; do sleep 0.2; done; : > "${flag}") &`,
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

// One real git init and empty commit, made once and copied into each hook row's directory: every row needs only a repository with a HEAD for the hook's rev-parse calls, and each git start costs seconds on this host.
let hookGitDir = ''
const hookGitTemplate = (): string => {
  if (hookGitDir !== '') return hookGitDir
  const tpl = mkdtempSync(path.join(tmpdir(), 'tg-prepush-hookgit-'))
  try {
    expect(spawnSync('git', ['init', '-q'], { cwd: tpl, timeout: SPAWN_TIMEOUT_MS }).status).toBe(0)
    // The secrets leg scans HEAD's tree, so the commit carries the repo's gitleaks config (the leg fails without it).
    copyFileSync(fileURLToPath(new URL('../.gitleaks.toml', import.meta.url)), path.join(tpl, '.gitleaks.toml'))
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

// The hook's own stop path, run for real: a temp copy of .lefthook-scripts and scripts, with the four leg scripts replaced by stubs that sleep for a set time and record their pid. The seam is the copy; nothing in the hook is stubbed but the legs.
describe('the hard stop ends the legs of a real hook run', () => {
  // The stub rows start a sleep tagged with RUN_TAG, so this sweep ends a stub a hook left running even when the row's own checks miss it. It runs once after the describe, not after each row: each run lists every process on the host through PowerShell, which costs seconds per row. A stub a row leaves unrecorded runs until then; the row's own afterEach ends the legs it records.
  afterAll(() => endTreesCarryingTag(RUN_TAG))

  // The rows below are gated on HOOK_BASH_HAS_ASSOC: the hook cannot start on a bash without associative arrays.
  const bashAvailable = (process.platform !== 'win32' || existsSync(GIT_BASH)) && HOOK_BASH_HAS_ASSOC

  // Only where GIT_BASH is older than 4.0: the rows below are skipped there, and this row pins the reason (the hook's `declare -A` is refused). CAPTURE: the `invalid option` text is from the macOS CI log of run 43028369623, job 130548734108.
  it.skipIf(HOOK_BASH_HAS_ASSOC)('the bash on this host has no associative arrays, which the hook declares at its top', () => {
    const r = spawnSync(GIT_BASH, ['-c', 'declare -A probe', RUN_TAG], { encoding: 'utf8' })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('invalid option')
  })

  const REPO = fileURLToPath(new URL('..', import.meta.url))
  // The stop fires as an event, not on the clock. The hook's start-up and planning are about 25 process starts before the first leg, 0.1 s each on a quiet host and 2 to 3 s each on this loaded Windows one (a stop timed against that start-up fired before any leg began, 2026-10-27), so a stub leg ends the watchdog by TERM once it has started: the watchdog's own TERM trap exits it, which wait_legs reads as the stop. HOOK_STOP_S is only the watchdog's own deadline, set past anything a row reaches.
  const HOOK_STOP_S = 300
  const POST_STOP_S = 2
  // Bash start-up before the hook's first line and process exit after its EXIT trap run outside the hook's clock, and the hook forks about six more processes after the stop (the reused-lines grep, the outcome record, the cut report) that no clock bounds, up to 3 s each on a loaded Windows host; this is that slack, stated, not measured.
  const SPAWN_SLACK_S = 20
  // The TERM wait and the cleanup the rows run with: the lowered values runHook passes as PREPUSH_TERM_WAIT_S and PREPUSH_STOP_CLEANUP_S, each at or below its shipped value.
  const TERM_S = 3
  const CLEAN_S = STOP_CLEANUP_S
  // From the event to the hook's return: the post-stop allowance, the TERM wait, the cleanup the hook keeps for itself, plus the spawn slack. A hook that waited for a stopped leg takes that leg's whole sleep, far past this.
  const TAIL_BOUND_S = POST_STOP_S + TERM_S + CLEAN_S + SPAWN_SLACK_S
  const LEGS = [
    { file: 'run-typecheck.sh', leg: 'typecheck', env: 'STUB_TYPECHECK_S' },
    { file: 'run-ts-checks.sh', leg: 'ts-checks', env: 'STUB_TS_CHECKS_S' },
    { file: 'run-test.sh', leg: 'tests', env: 'STUB_TESTS_S' },
    { file: 'wsl-test.sh', leg: 'wsl-test', env: 'STUB_WSL_S' },
  ] as const
  let dir = ''
  let stubs = ''
  let leftLegs = false
  let leftHung = false
  // How long the hung node stub sleeps: past the tail bound, so a hook that waits for it fails the bound.
  const HANG_S = 80

  const stubSource = (leg: (typeof LEGS)[number], ignoresTerm: boolean): string =>
    [
      '#!/usr/bin/env bash',
      `echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"$STUB_DIR/${leg.leg}.pid"`,
      ignoresTerm ? "trap '' TERM" : '',
      // Echoes the skip line: FORMAT-DERIVED wsl-test.sh:16 (emulated timing) prints it; :85 repeats it.
      leg.leg === 'wsl-test' ? 'if [[ -n "${STUB_WSL_SKIP:-}" ]]; then echo "$STUB_WSL_SKIP"; fi' : '',
      // The leg named by STUB_FIRE_STOP fires the stop once it is running, then sleeps like any other leg. With STUB_FIRE_AFTER_TESTS the firing leg waits for the tests leg's done file and then 3 s, so the hook has read that leg's end before the stop comes.
      `if [[ "\${STUB_FIRE_STOP:-}" == "${leg.leg}" && "\${STUB_FIRE_AFTER_TESTS:-}" == "1" ]]; then`,
      '  until [[ -e "$STUB_DIR/tests.done" ]]; do sleep 1; done',
      '  sleep 3',
      'fi',
      `if [[ "\${STUB_FIRE_STOP:-}" == "${leg.leg}" ]]; then`,
      // STUB_AWAIT_DONE names the legs whose done marker the firing stub waits for, so the stop comes after they end.
      '  for w in ${STUB_AWAIT_DONE:-}; do until [[ -e "$STUB_DIR/$w.done" ]]; do sleep 1; done; done',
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

  // tailS: seconds from the stub's stop event to the hook's return, or null when no stub fired one. A hook row has no wall-clock budget of its own: the hook's start-up is bounded by the hard stop it runs under, so the row may take that stop and the tail, as a hang guard (vitest's 60 s default is for rows that spawn one short script).
  const HOOK_ROW_TIMEOUT_MS = (HOOK_STOP_S + TAIL_BOUND_S) * 1000
  const hookRow = (name: string, fn: () => void, onlyWindows = false): void => {
    it.skipIf(!bashAvailable || (onlyWindows && process.platform !== 'win32'))(name, fn, HOOK_ROW_TIMEOUT_MS)
  }

  // What the firing stub saw of the watchdog pid it signalled: live, gone, or absent when the stub never reached that line.
  const watchdogState = (): string => (existsSync(path.join(stubs, 'watchdog.state')) ? readFileSync(path.join(stubs, 'watchdog.state'), 'utf8').trim() : 'absent')
  // `expectSignal` names a signal death the row causes on purpose (a hook killed outright); any other signal still throws from spawnSyncOwned.
  const runHook = (extra: Record<string, string>, timeoutMs: number = HOOK_ROW_TIMEOUT_MS, expectSignal?: NodeJS.Signals, untagged?: boolean): { status: number | null; out: string; elapsedS: number; tailS: number | null; timedOut: boolean } => {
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
    const firedFile = path.join(stubs, 'fired.epoch')
    const tailS = existsSync(firedFile) ? ended / 1000 - Number(readFileSync(firedFile, 'utf8').trim()) : null
    // With no fired.epoch the tail is unknown: lead the output with that and the stubs listing, so a failing row shows what the stubs did; prepended so the legs line stays last.
    const noTail = tailS === null ? `fired.epoch absent; stubs dir: ${readdirSync(stubs).join(', ')}\n` : ''
    return { status: r.status, out: noTail + readFileSync(outFile, 'utf8'), elapsedS: (ended - started) / 1000, tailS, timedOut: r.error !== undefined }
  }

  hookRow('a run with no leg past the stop passes, prints no stop notice and ends with the legs line', () => {
    const r = runHook({})
    expect(r.timedOut).toBe(false)
    expect(r.status).toBe(0)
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
    expect(r.timedOut).toBe(false)
    expect(r.status).toBe(0)
    expect(r.out.split('\n')).toContain('wsl-test: WSL distro Ubuntu not available, skipping')
  })

  hookRow('a passing WSL leg that left the native tests out prints the warning and the notice, and nothing else it logged', () => {
    // FORMAT-DERIVED: the two lines wsl-test.sh echoes when provision_rust fails, plus one of its other lines that must stay out of the output.
    const logged = ['wsl-test: running npm test in /tmp/x', 'wsl-test: WARNING: rust toolchain unavailable in WSL: no network', 'wsl-test: the native hook client tests are NOT run on this push'].join('\n')
    const r = runHook({ TG_PREPUSH_WSL: '1', STUB_WSL_SKIP: logged })
    expect(r.timedOut).toBe(false)
    expect(r.status).toBe(0)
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

  // A scan still running at the stop is never verified, so the push fails, and the line names the scan.
  hookRow('a stopped secrets scan fails the push and names the leg', () => {
    writeFileSync(path.join(dir, '.lefthook-scripts', 'secrets-push.sh'), '#!/usr/bin/env bash\nsleep 60\n')
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TESTS_S: '60' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain(`secrets was still running at the ${HOOK_STOP_S}s hard stop`)
    expect(r.out).toMatch(/secrets=aborted/)
    expect(r.status, r.out).toBe(1)
  })

  hookRow('a stopped typecheck fails the push', () => {
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TYPECHECK_S: '60' })
    expect(r.timedOut, r.out).toBe(false)
    expect(watchdogState(), r.out).toBe('live')
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain(`typecheck was still running at the ${HOOK_STOP_S}s hard stop`)
    expect(r.status, r.out).toBe(1)
  })

  // A fork in the stop-firing stub that takes longer than the whole tail bound is the stub's slowness, not the hook's: the tail starts at the signal.
  hookRow('a slow fork in the stub before it signals the stop is not counted in the hook tail', () => {
    // Smaller injected TERM and cleanup bounds shrink the tail to 25 s, so the fork delay needs only 27 s to exceed it.
    const bound = POST_STOP_S + 1 + 2 + SPAWN_SLACK_S
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TYPECHECK_S: '200', STUB_FORK_DELAY: String(bound + 2), PREPUSH_TERM_WAIT_S: '1', PREPUSH_STOP_CLEANUP_S: '2' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(bound)
    expect(r.status, r.out).toBe(1)
  })

  hookRow('a stopped lint fails the push', () => {
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TS_CHECKS_S: '60' })
    expect(r.timedOut, r.out).toBe(false)
    expect(watchdogState(), r.out).toBe('live')
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain(`lint was still running at the ${HOOK_STOP_S}s hard stop`)
    expect(r.status, r.out).toBe(1)
  })

  // A watchdog that exits by TERM leaves no flag, so it is an early death, not a stop: wait_legs starts it again for the same deadline.
  hookRow('a hard-stop watchdog ended early by TERM is started again and the run still finishes its legs', () => {
    const r = runHook({ STUB_EARLY_KILL_LEG: 'typecheck', STUB_TYPECHECK_S: '3' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.out).toContain('pre-push: the hard-stop watchdog ended early at ')
    expect(r.out).toContain(' without firing; starting it again')
    expect(r.out, r.out).not.toContain('still running at the')
    expect(existsSync(path.join(stubs, 'typecheck.done')), r.out).toBe(true)
    expect(r.status, r.out).toBe(0)
  })

  // Killed again after the restart, the watchdog has ended early twice: the legs it was to end are not verified, so the run names it and fails.
  hookRow('a hard-stop watchdog ended early twice fails the push and names it', () => {
    const r = runHook({ STUB_EARLY_KILL_LEG: 'typecheck', STUB_EARLY_KILLS: '2', STUB_TYPECHECK_S: '60' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.out).toContain('pre-push: the hard-stop watchdog ended early twice')
    expect(r.status, r.out).toBe(1)
  })

  // A parallel WSL leg is not in the first wait; its stub ignores TERM, so only the TERM wait and the tree kill end it. It fires the stop, so it is running when the stop comes.
  hookRow('a parallel WSL leg started before the stop is ended by it, even when it ignores TERM', () => {
    const r = runHook({ PREPUSH_PARALLEL_WSL: '1', TG_PREPUSH_WSL: '1', STUB_FIRE_STOP: 'wsl-test', STUB_TYPECHECK_S: '60', STUB_WSL_S: '50' })
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain('stopped the wsl leg after')
    expect(r.out).toMatch(/wsl=aborted/)
    expect(r.status, r.out).toBe(1)
  })

  // The secret scan's scratch copy is made under TMPDIR, and a stop that kills the scan skips its own EXIT trap, so run-all-checks.sh must remove the copy after the kill. The gitleaks stub records the scratch dirs it finds, then fires the stop, so the scan is running when the stop comes.
  hookRow('a hard stop during the secret scan removes the scan scratch copy it left behind', () => {
    const bin = path.join(dir, 'secretbin')
    const tmp = path.join(dir, 'tmp')
    const found = path.join(stubs, 'secrets.dirs')
    mkdirSync(bin)
    const gitleaks = path.join(bin, 'gitleaks')
    writeFileSync(
      gitleaks,
      [
        '#!/usr/bin/env bash',
        'for d in "$TMPDIR"/token-goat-secrets.*; do [ -e "$d" ] && basename "$d"; done > "$STUB_DIR/secrets.dirs"',
        'hard_pid="$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"',
        'kill -USR1 "$hard_pid"',
        'sleep 60',
        '',
      ].join('\n'),
    )
    chmodSync(gitleaks, 0o755)
    const r = runHook({ PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}` })
    expect(r.timedOut, r.out).toBe(false)
    // A stopped scan was never verified, so the push fails; the stopped-secrets row asserts its line.
    expect(r.out).toContain(`hard stop at ${HOOK_STOP_S}s`)
    expect(r.status, r.out).not.toBe(0)
    const names = existsSync(found) ? readFileSync(found, 'utf8').split('\n').filter((n) => n !== '') : []
    expect(names, `the secret scan never ran in a scratch copy, so the row proves nothing\n${r.out}`).not.toEqual([])
    for (const name of names) {
      expect(name.startsWith('token-goat-secrets.')).toBe(true)
      expect(existsSync(path.join(tmp, name)), `the stopped secret scan left ${name} behind in TMPDIR`).toBe(false)
    }
  })

  // Windows only: a taskkill stub on PATH ends nothing, so each stopped leg survives its kill. The hook must report them by pid and return at the allowance.
  hookRow('a leg that survives its kill does not hold the hook past the post-stop allowance', () => {
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'taskkill'), '#!/usr/bin/env bash\nexit 0\n')
    const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TESTS_S: '60', PATH: `${slash(bin)};${process.env.PATH ?? ''}` })
    // The stopped leg is alive by design here, so the afterEach ends it by its recorded pid.
    leftLegs = true
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain(`still running ${POST_STOP_S}s after the hard stop, not waited on (name=pid):`)
  }, true)

  // Windows only: a native taskkill stub (a copy of node.exe named taskkill.exe whose preload records its pid and never returns) outlasts the 2 s kill window, so cap_kill_all ends the kill job; the native stub, a child of that job and not ended by the job's death, must be ended with it. Inert unless the dir is first on PATH and NODE_OPTIONS names the preload, which only acts inside a process named taskkill.exe.
  hookRow('a taskkill that hangs past the kill window does not outlive the hook', () => {
    const bin = path.join(dir, 'hangbin')
    mkdirSync(bin)
    copyFileSync(process.execPath, path.join(bin, 'taskkill.exe'))
    const preload = path.join(dir, 'hang-taskkill.cjs')
    writeFileSync(preload, "if (/taskkill\\.exe$/i.test(process.execPath)) { require('node:fs').appendFileSync(process.env.STUB_DIR + '/hung-taskkill.pids', process.pid + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300000) }\n")
    const pidFile = path.join(stubs, 'hung-taskkill.pids')
    try {
      const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TESTS_S: '60', PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}`, NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--require ${slash(preload)}`].filter(Boolean).join(' ') })
      // The legs survive the stub kills by design, so the afterEach ends them by their recorded pids.
      leftLegs = true
      expect(existsSync(pidFile), r.out).toBe(true)
      expect(r.tailS, r.out).not.toBeNull()
      expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
      const pids = readFileSync(pidFile, 'utf8')
        .split('\n')
        .map((l) => Number(l.trim()))
        .filter((p) => Number.isInteger(p) && p > 0)
      const stillUp = (): number[] =>
        pids.filter((p) => {
          try {
            process.kill(p, 0)
            return true
          } catch {
            return false
          }
        })
      // Windows tears a killed process down asynchronously, so a 5 s poll tells that from the 300 s hang.
      let alive = stillUp()
      for (let i = 0; i < 25 && alive.length > 0; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
        alive = stillUp()
      }
      expect(alive, `hung taskkill stubs still running after the hook exited\n${r.out}`).toEqual([])
    } finally {
      // Every stub tree is ended here on every path, whether or not the hook ended it.
      if (existsSync(pidFile)) {
        for (const l of readFileSync(pidFile, 'utf8').split('\n')) {
          const p = Number(l.trim())
          if (Number.isInteger(p) && p > 0) killIfCommandLine(p, (commandLine) => /taskkill\.exe/i.test(commandLine), { tree: true })
        }
      }
    }
  }, true)

  // The seam for the two rows below is a node stub first on PATH (the hook runs node by name): it hangs only the duration-record call (test-durations.mjs --record) and passes every other call to the real node, so the hook's own fork is what stalls. It records its pid so the afterEach can end a hang the hook failed to end.
  const hangingNode = (fires: boolean, gatedKill = false): Record<string, string> => {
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

  // Windows only: every taskkill hangs, so no tree kill can end the stopped leg inside any kill window; the hook must still end the leg itself (kill -KILL, no taskkill), confirm it, and return inside the tail bound with the leg gone.
  hookRow('a leg whose every taskkill hangs is ended directly and does not outlive the hook', () => {
    const bin = path.join(dir, 'hangbin')
    mkdirSync(bin)
    copyFileSync(process.execPath, path.join(bin, 'taskkill.exe'))
    const preload = path.join(dir, 'hang-taskkill.cjs')
    writeFileSync(preload, "if (/taskkill\\.exe$/i.test(process.execPath)) { require('node:fs').appendFileSync(process.env.STUB_DIR + '/hung-taskkill.pids', process.pid + '\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300000) }\n")
    const pidFile = path.join(stubs, 'hung-taskkill.pids')
    const legUp = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    try {
      const r = runHook({ STUB_FIRE_STOP: 'tests', STUB_TESTS_S: '60', PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}`, NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--require ${slash(preload)}`].filter(Boolean).join(' ') })
      leftLegs = true
      expect(r.timedOut, r.out).toBe(false)
      expect(r.tailS, r.out).not.toBeNull()
      expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
      const pid = Number(readFileSync(path.join(stubs, 'tests.pid'), 'utf8').trim())
      expect(Number.isInteger(pid)).toBe(true)
      // Windows tears a killed process down asynchronously, so a 5 s poll tells that from the 60 s sleep.
      for (let i = 0; i < 25 && legUp(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
      expect(legUp(pid), `tests leg ${pid} outlived the hook\n${r.out}`).toBe(false)
    } finally {
      // Every hung taskkill tree is ended here on every path; the leg is ended by its recorded pid in the afterEach.
      if (existsSync(pidFile)) {
        for (const l of readFileSync(pidFile, 'utf8').split('\n')) {
          const p = Number(l.trim())
          if (Number.isInteger(p) && p > 0) killIfCommandLine(p, (commandLine) => /taskkill\.exe/i.test(commandLine), { tree: true })
        }
      }
    }
  }, true)

  // The Windows pid of the cleanup process, from the first line of its record beside the failed-store.
  const reaperWinpid = (): number => reaperRecordPid(reaperRecord()) ?? 0
  const reaperRecord = (): string => {
    const record = path.join(dir, 'store', 'reaper-last.txt')
    return existsSync(record) ? readFileSync(record, 'utf8') : ''
  }
  // A seconds stamp the cleanup process wrote on its own clock ("hook gone: 41", "exit: 53"), or null when the record has none.
  const reaperStamp = (name: string): number | null => {
    const m = new RegExp(`^${name}: (\\d+)$`, 'm').exec(reaperRecord())
    return m === null ? null : Number(m[1])
  }
  const goneWithin = (pid: number, limitS: number): boolean => {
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
  // A leg stub that registers its pid, starts an msys child, then kills the hook itself with -KILL (no exit trap runs): only the cleanup process, which outlives the hook, can end what the hook left.
  hookRow('a hook killed outright leaves no leg and no cleanup process behind', () => {
    writeFileSync(
      path.join(dir, '.lefthook-scripts', 'run-test.sh'),
      [
        '#!/usr/bin/env bash',
        'echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"$STUB_DIR/tests.pid"',
        'sleep 90 9<&- &',
        'echo "$(cat /proc/$!/winpid 2>/dev/null || echo $!)" >"$STUB_DIR/tests-child.pid"',
        'kill -KILL "$PPID"',
        'sleep 90',
        '',
      ].join('\n'),
    )
    // The stub kills the hook with SIGKILL on purpose, so that signal death is the one this row expects; the run is untagged so the reap does not end the cleanup process before its own grace.
    const r = runHook({}, HOOK_ROW_TIMEOUT_MS, 'SIGKILL', true)
    leftLegs = true
    const pids = ['tests.pid', 'tests-child.pid'].map((n) => Number(readFileSync(path.join(stubs, n), 'utf8').trim()))
    for (const pid of pids) expect(goneWithin(pid, REAP_GRACE_S + 5), `leg process ${pid} outlived the hook\n${r.out}`).toBe(true)
    const reaper = reaperWinpid()
    expect(reaper, `no cleanup process record\n${r.out}`).toBeGreaterThan(1)
    expect(goneWithin(reaper, REAP_GRACE_S + 5), `the cleanup process ${reaper} outlived the hook`).toBe(true)
  })

  // Windows only: the stopped leg cannot be ended (kill is shadowed through BASH_ENV so a -KILL of the leg's pid does nothing, and taskkill is a stub), so the hook exits with it still alive and must say which, where the record will name it; the cleanup process then records it as left running and exits by its deadline.
  hookRow('a leg still dying at the hook exit is named with the path of the cleanup record', () => {
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'taskkill'), '#!/usr/bin/env bash\nexit 0\n')
    const shadow = path.join(dir, 'kill-shadow.sh')
    writeFileSync(shadow, ['kill() {', '  local a m=""', '  if [[ -r "$STUB_DIR/unkillable" ]]; then read -r m <"$STUB_DIR/unkillable" || true; fi', '  for a in "$@"; do', '    if [[ -n "$m" && "$a" == "$m" && "$*" == *-KILL* ]]; then return 0; fi', '  done', '  builtin kill "$@"', '}', ''].join('\n'))
    writeFileSync(
      path.join(dir, '.lefthook-scripts', 'run-test.sh'),
      [
        '#!/usr/bin/env bash',
        'echo "$(cat /proc/$$/winpid 2>/dev/null || echo $$)" >"$STUB_DIR/tests.pid"',
        'echo $$ >"$STUB_DIR/unkillable"',
        'printf "%s\\n" "$EPOCHREALTIME" >"$STUB_DIR/fired.epoch"',
        'kill -USR1 "$(cat "$TMPDIR"/token-goat-pre-push.*/hard-stop.pid)"',
        // A loop, not a last `sleep`: the cleanup process ends the sleep child (only the leg's own pid is shadowed), and a script whose last command was that sleep would then end by itself, so the leg would be truly gone and "ended" would be the right record.
        'while [[ -e "$STUB_DIR/unkillable" ]]; do sleep 1; done',
        '',
      ].join('\n'),
    )
    const r = runHook({ BASH_ENV: slash(shadow), PATH: `${slash(bin)}${path.delimiter}${process.env.PATH ?? ''}` })
    leftLegs = true
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    const record = slash(path.join(dir, 'store', 'reaper-last.txt'))
    expect(r.out).toContain(`records any it cannot end in ${record}`)
    expect(r.out).toContain('CI runs the full suite on pushes to main and on pull requests')
    const reaper = reaperWinpid()
    expect(reaper, `no cleanup process record\n${r.out}`).toBeGreaterThan(1)
    expect(goneWithin(reaper, REAP_GRACE_S + 10), `the cleanup process ${reaper} outlived its deadline`).toBe(true)
    const pid = readFileSync(path.join(dir, 'store', 'reaper-last.txt'), 'utf8')
    expect(pid).toContain(`left running: ${readFileSync(path.join(stubs, 'unkillable'), 'utf8').trim()}`)
  }, true)

  // Used only by the surviving-leg row below: either notice proves the tail deadline passed before the node fork was needed (the fork was ended at the deadline, or a slow stop kill used the whole tail first and it was skipped), and that row's subject is the surviving leg being ended, not which tail branch ran.
  const TAIL_PASSED_FOR_NODE = /the hard stop left no time for 'node'|no time left after the hard stop, so 'node' was skipped/

  // R4: a fork that starts inside the tail and hangs (the duration record of the Windows leg, which finished before the stop) is ended at the tail deadline, so the hook returns inside the tail bound instead of waiting out the whole hang.
  hookRow('a fork that hangs inside the tail is ended at the tail deadline', () => {
    const r = runHook({ STUB_FIRE_STOP: 'typecheck', STUB_FIRE_AFTER_TESTS: '1', STUB_TYPECHECK_S: '60', ...hangingNode(false) })
    leftHung = true
    // The tail bound is asserted first: a hook that did not return in time reaches the spawn timeout, which would otherwise hide as a timeout.
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.timedOut, r.out).toBe(false)
    expect(r.out).toContain("the hard stop left no time for 'node'")
    // The bounded calls after the tail closed fork nothing: each says so, and none reaches the kill poll.
    expect(r.out, 'a bounded call after the tail closed was not skipped').toMatch(/no time left after the hard stop, so '.+' was skipped/)
  })

  // A leg that survives the stop's own kill is still alive when the tail deadline has passed (the hung fork above runs it out), so the exit trap's kill runs with a deadline already past and must still end the leg and its tree.
  hookRow('a leg that survives the stop is ended by the exit trap after the tail deadline has passed', () => {
    const r = runHook({ STUB_FIRE_STOP: 'typecheck', STUB_FIRE_AFTER_TESTS: '1', STUB_TYPECHECK_S: '60', ...hangingNode(false, true) })
    leftHung = true
    leftLegs = true
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out, 'the tail deadline had not passed for the node fork').toMatch(TAIL_PASSED_FOR_NODE)
    const pid = Number(readFileSync(path.join(stubs, 'typecheck.pid'), 'utf8').trim())
    expect(Number.isInteger(pid)).toBe(true)
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    expect(alive, `typecheck leg ${pid} outlived the hook\n${r.out}`).toBe(false)
  }, true)

  // R3: a fork that hangs before any stop is ended by the stop; the stub fires the stop (USR1 makes the watchdog write the flag, as the clock would) from inside the hung call.
  hookRow('a fork that hangs before the stop is ended when the stop fires', () => {
    const r = runHook(hangingNode(true))
    leftHung = true
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain("the hard stop left no time for 'node'")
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

// Ends the process tree of every process whose live command line carries `tag`, so a stub a run tagged is ended even after its owner is gone; Windows only.
function endTreesCarryingTag(tag: string): void {
  if (process.platform !== 'win32') return
  const q = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' -and $_.ProcessId -ne $PID }).ProcessId`], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
  const pids = (q.stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1)
  killAllIfCommandLine(pids, (commandLine) => commandLine.includes(tag), { tree: true })
}

// Ends the process tree of each pid a test recorded in a pid file. A pid is ended only while its command line, read right now, is a bash that names the row's own temp directory (`owner`): a bash alone is not proof, since Windows hands a freed pid to the next process it starts and a recorded winpid goes stale when a forked bash execs, so a recorded pid can now be an unrelated session's bash. The tree goes with it, since a plain kill leaves the children behind on Windows. A hook run the spawn timeout ended lost only its top bash: every process still naming the row's unique directory in its command line is the row's own, and holds the directory (EPERM on removal). Windows only; elsewhere the process group ends with the spawn. `held` are children the row itself spawned: when the command-line query fails under load, the live handle proves identity.
function endRecordedTrees(pidFiles: string[], owner: string, held: ChildProcess[] = []): void {
  const tag = path.basename(owner)
  for (const file of pidFiles) {
    if (!existsSync(file)) continue
    const pid = Number(readFileSync(file, 'utf8').trim())
    if (!Number.isInteger(pid)) continue
    killIfCommandLine(pid, (commandLine) => /bash/i.test(commandLine) && commandLine.includes(tag), { tree: true, tied: tiedToHandles(held) })
  }
}
