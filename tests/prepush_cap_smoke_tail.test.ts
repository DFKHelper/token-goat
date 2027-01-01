/** Further real hook run rows of prepush_cap_smoke.test.ts, split so no one file holds a worker for long; the setup is in helpers/prepush_hook_rows.ts. */
import path from 'node:path'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, expect } from 'vitest'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { slash, REAP_GRACE_S, TAIL_BOUND_S, dir, stubs, noteLeftLegs, noteLeftHung, HOOK_ROW_TIMEOUT_MS, hookRow, runHook, hangingNode, reaperWinpid, goneWithin, TAIL_PASSED_FOR_NODE, testsLegState, useHookRows, useSmokeCanary } from './helpers/prepush_hook_rows.js'

// The hook's own stop path, run for real: a temp copy of .lefthook-scripts and scripts, with the four leg scripts replaced by stubs that sleep for a set time and record their pid. The seam is the copy; nothing in the hook is stubbed but the legs.
describe('the hard stop ends the legs of a real hook run', () => {
  useHookRows()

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
      noteLeftLegs()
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
      noteLeftLegs()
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
    noteLeftLegs()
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
    noteLeftLegs()
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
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

  // R4: a fork that starts inside the tail and hangs (the duration record of the Windows leg, which finished before the stop) is ended at the tail deadline, so the hook returns inside the tail bound instead of waiting out the whole hang.
  hookRow('a fork that hangs inside the tail is ended at the tail deadline', () => {
    const r = runHook({ STUB_FIRE_STOP: 'typecheck', STUB_FIRE_AFTER_TESTS: '1', STUB_TYPECHECK_S: '60', ...hangingNode(false) })
    noteLeftHung()
    expect(testsLegState(), `the tests leg was still alive, or never marked done, when the stop fired\n${r.out}`).not.toMatch(/alive|never-done/)
    // The tail bound is asserted before the timeout: a hook that did not return in time reaches the spawn timeout, which would otherwise hide as a timeout.
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.timedOut, r.out).toBe(false)
    expect(testsLegState(), r.out).toBe('reaped')
    expect(r.out).toContain("the hard stop left no time for 'node'")
    // The bounded calls after the tail closed fork nothing: each says so, and none reaches the kill poll.
    expect(r.out, 'a bounded call after the tail closed was not skipped').toMatch(/no time left after the hard stop, so '.+' was skipped/)
  })

  // A leg that survives the stop's own kill is still alive when the tail deadline has passed (the hung fork above runs it out), so the exit trap's kill runs with a deadline already past and must still end the leg and its tree.
  hookRow('a leg that survives the stop is ended by the exit trap after the tail deadline has passed', () => {
    const r = runHook({ STUB_FIRE_STOP: 'typecheck', STUB_FIRE_AFTER_TESTS: '1', STUB_TYPECHECK_S: '60', ...hangingNode(false, true) })
    noteLeftHung()
    noteLeftLegs()
    expect(testsLegState(), `the tests leg was still alive, or never marked done, when the stop fired\n${r.out}`).toBe('reaped')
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
    noteLeftHung()
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain("the hard stop left no time for 'node'")
  })
})

useSmokeCanary()
