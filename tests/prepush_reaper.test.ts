/** The pre-push cleanup process (.lefthook-scripts/prepush-reaper.sh), run for real from a small driver that sources prepush-cap.sh, registers a leg and exits as the hook does: the leg and its tree must be ended within REAP_GRACE_S of the hook's exit even where taskkill leaves a child or hangs, a process it cannot end must be named in the record, and the cleanup process itself must be gone. */
import path from 'node:path'
import { type SpawnSyncReturns } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { HARD_STOP_DEFAULT_S } from '../scripts/prepush-budget.mjs'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { GIT_BASH, CAP_SCRIPT, REPO, slash, bashAvailable, SPAWN_TIMEOUT_MS, SHIPPED_REAP_GRACE_S, SHIPPED_KILL_WIN_S, REAP_GRACE_S, alive, untilEvent, untilGone, untilOurProcessGone, ROW_TIMEOUT_MS, dir, tag, tracked, noteSpawned, file, num, record, ticksAfterHookGone, runDriver, writeStubReaper, writeHangTaskkill, hungTaskkillPids, trackHungTaskkills, procShadow, taskkillStub, useReaperRows, useReaperCanary } from './helpers/prepush_reaper_rows.js'

it('the script ships a 30 s cleanup grace', () => {
  expect(SHIPPED_REAP_GRACE_S).toBe(30)
  expect(SHIPPED_KILL_WIN_S).toBe(5)
})

describe('the pre-push cleanup process', { timeout: ROW_TIMEOUT_MS }, () => {
  useReaperRows()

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
    noteSpawned()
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
    noteSpawned()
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
})

useReaperCanary()
