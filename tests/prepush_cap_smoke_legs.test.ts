/** Further real hook run rows of prepush_cap_smoke.test.ts, split so no one file holds a worker for long; the setup is in helpers/prepush_hook_rows.ts. */
import path from 'node:path'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, expect } from 'vitest'
import { slash, RUN_TAG, HOOK_STOP_S, POST_STOP_S, SPAWN_SLACK_S, TAIL_BOUND_S, dir, stubs, noteLeftLegs, hookRow, watchdogState, runHook, useHookRows, useSmokeCanary } from './helpers/prepush_hook_rows.js'

// The hook's own stop path, run for real: a temp copy of .lefthook-scripts and scripts, with the four leg scripts replaced by stubs that sleep for a set time and record their pid. The seam is the copy; nothing in the hook is stubbed but the legs.
describe('the hard stop ends the legs of a real hook run', () => {
  useHookRows()

  // A scan still running at the stop is never verified, so the push fails, and the line names the scan.
  hookRow('a stopped secrets scan fails the push and names the leg', () => {
    writeFileSync(path.join(dir, '.lefthook-scripts', 'secrets-push.sh'), `#!/usr/bin/env bash\nsleep 60.${RUN_TAG}\n`)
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
        `sleep 60.${RUN_TAG}`,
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
    noteLeftLegs()
    expect(r.timedOut, r.out).toBe(false)
    expect(r.tailS, r.out).not.toBeNull()
    expect(r.tailS, r.out).toBeLessThan(TAIL_BOUND_S)
    expect(r.out).toContain(`still running ${POST_STOP_S}s after the hard stop, not waited on (name=pid):`)
  }, true)
})

useSmokeCanary()
