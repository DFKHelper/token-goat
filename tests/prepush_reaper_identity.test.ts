// Runs the real ent_alive, ent_unknown, ent_ours and kill_tree from prepush-reaper.sh in a bash driver, with the identity reads and the pid checks stubbed.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSyncOwned } from './helpers/spawn_owned.js'

const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const REAPER = fileURLToPath(new URL('../.lefthook-scripts/prepush-reaper.sh', import.meta.url))
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
const slash = (p: string): string => p.replace(/\\/g, '/')
// Bounds a hang only; the driver runs straight through and nothing waits on a clock.
const SPAWN_TIMEOUT_MS = 60_000
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// Extracts the named functions from the reaper, runs `stubs` then `body` in a driver, and returns its stdout and stderr: any stderr fails an exact match.
function runDriver(stubs: string, body: string): string {
  const root = mkdtempSync(path.join(tmpdir(), 'tg-reaper-identity-'))
  roots.push(root)
  const driver = path.join(root, 'driver.sh')
  writeFileSync(
    driver,
    [
      'rec() { :; }',
      'backstop() { :; }',
      'name_unreadable() { :; }',
      stubs,
      `eval "$(sed -n '/^ent_alive() {/,/^}/p;/^ent_unknown() {/,/^}/p;/^ent_ours() {/,/^}/p;/^kill_tree() {/,/^}/p' "${slash(REAPER)}")"`,
      body,
      '',
    ].join('\n'),
  )
  const run = spawnSyncOwned(GIT_BASH, [slash(driver)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: root })
  return `${run.stdout}${run.stderr}`
}

// One entry, pid 4242, anchored on an earlier tick with start time start-A; the identity read returns $FAKE_SS.
const ANCHORED = [
  'K_PID=(4242); K_START=("start-A"); K_SEEN=(); K_PPID=(); K_BORN=(0); K_GONE=(); K_UNK=(); K_TOP=(); K_JOB=()',
  'TICKS=5; SETTLE_TICKS=3',
  'pid_exists() { return 0; }',
  'exec_continues() { return 1; }',
  'proc_id() { ST=S; PP=1; SS="$FAKE_SS"; }',
  'proc_is_same() { proc_id "$1"; [[ -n "$SS" && "$SS" == "$2" ]]; }',
].join('\n')

// No /proc on this host: the identity and the children come from other tools; 100 has children 200 and this shell's own pid, 200 has child 300.
const NO_PROC = [
  'PROC_ROOT=/no-such-proc-root',
  'kill() { echo "kill $*"; return 0; }',
  'pgrep() { case "$2" in 100) echo "200 $$" ;; 200) echo 300 ;; esac; }',
].join('\n')

describe.skipIf(!bashAvailable)('ent_ours on an anchored pid', () => {
  // Provenance: HAND-DERIVED. The identity read fails this tick while the pid still exists, so the entry is unproven and nothing may be signaled.
  it('does not count an anchored pid as ours while its identity is unreadable', () => {
    const out = runDriver(ANCHORED, 'FAKE_SS=""\nif ent_ours 0; then echo ours=1; else echo ours=0; fi')
    expect(out).toBe('ours=0\n')
  })

  // Provenance: HAND-DERIVED. The identity still matches the recorded start time, so the anchored pid is ours.
  it('counts an anchored pid as ours while its identity still matches its start time', () => {
    const out = runDriver(ANCHORED, 'FAKE_SS="start-A"\nif ent_ours 0; then echo ours=1; else echo ours=0; fi')
    expect(out).toBe('ours=1\n')
  })
})

describe.skipIf(!bashAvailable)('kill_tree on a host without /proc', () => {
  // Provenance: HAND-DERIVED. The stubbed tree is 100 -> 200 -> 300 plus this shell among 100's children; each descendant is ended deepest first and the shell is never signaled.
  it('ends each descendant through pgrep -P, deepest first, and never this shell', () => {
    expect(runDriver(NO_PROC, 'kill_tree 100')).toBe('kill -KILL 300\nkill -KILL 200\n')
  })

  // Provenance: HAND-DERIVED. The watchdog is a subshell of the shell whose tree it ends, so real pgrep lists the watchdog itself; the sleep is the tree's other child and ends by itself after 30 s if the kill never comes.
  it.skipIf(process.platform === 'win32')('spares the subshell that walks its own parent and ends the other child', () => {
    const body = [
      'exec 2>/dev/null',
      'sleep 30 >/dev/null & child=$!',
      '( kill_tree "$$"; echo survived ) & walker=$!',
      'wait "$walker"; echo "walker=$?"',
      'wait "$child"; echo "child=$?"',
    ].join('\n')
    expect(runDriver('PROC_ROOT=/no-such-proc-root', body)).toBe('survived\nwalker=0\nchild=137\n')
  })
})
