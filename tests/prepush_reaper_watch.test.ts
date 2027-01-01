/** Further rows of prepush_reaper.test.ts, split so no one file holds a worker for long; the setup is in helpers/prepush_reaper_rows.ts. */
import path from 'node:path'
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { GIT_BASH, REAPER_SCRIPT, slash, bashAvailable, SPAWN_TIMEOUT_MS, REAP_GRACE_S, alive, untilGone, ROW_TIMEOUT_MS, dir, file, num, record, stamp, ticksAfterHookGone, runDriver, procShadow, taskkillStub, runLib, runWatched, useReaperRows, useReaperCanary } from './helpers/prepush_reaper_rows.js'

describe('the pre-push cleanup process', { timeout: ROW_TIMEOUT_MS }, () => {
  useReaperRows()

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
})

useReaperCanary()
