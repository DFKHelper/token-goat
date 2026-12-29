// Runs the real record_leg_outcome of run-all-checks.sh, with the real failed-files tool, over a planted record, and the focus step that picks the guards the commit hook already passed.
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const REPO = fileURLToPath(new URL('..', import.meta.url))
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
// The script declares associative arrays, which the hook wrapper runs under a bash 5; a bash older than 4 cannot run the driver.
const bashHasArrays = bashAvailable && spawnSyncOwned(GIT_BASH, ['-c', 'declare -A x'], { encoding: 'utf8', timeout: 60_000, returnOnTimeout: true }).status === 0
const slash = (p: string): string => p.replace(/\\/g, '/')
// Bounds a hang only; the driver runs straight through and nothing waits on a clock.
const SPAWN_TIMEOUT_MS = 60_000
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

type Outcome = {
  /** the recorded failing files, planted under the leg */
  recorded: string[]
  /** the leg's focus list after the run, or null for a full leg */
  focus: string[] | null
  /** the files the green filter dropped, or null for none written */
  reused: string[] | null
  /** the text of the leg's deadline cut report, or null for none */
  cut: string | null
  failed?: boolean
}

// Provenance: FORMAT-DERIVED. The store layout is what saveStore in scripts/prepush-failed.mjs writes: one entry per leg with the sha and the failing files.
function runOutcome(o: Outcome): { out: string; store: { win?: { sha: string; files: string[] } }; status: number | null } {
  const root = mkdtempSync(path.join(tmpdir(), 'tg-leg-outcome-'))
  roots.push(root)
  const logDir = path.join(root, 'log')
  mkdirSync(logDir)
  const store = path.join(root, 'state', 'last-failed.json')
  mkdirSync(path.dirname(store))
  writeFileSync(store, `${JSON.stringify({ win: { sha: 'abc123', files: o.recorded } })}\n`)
  writeFileSync(path.join(logDir, 'tests.log'), ' Test Files  1 passed (1)\n')
  const focusFile = path.join(root, 'focus.txt')
  if (o.focus !== null) writeFileSync(focusFile, o.focus.map((f) => `${f}\n`).join(''))
  const reusedFile = path.join(root, 'reused.txt')
  if (o.reused !== null) writeFileSync(reusedFile, o.reused.map((f) => `${f}\n`).join(''))
  if (o.cut !== null) writeFileSync(path.join(logDir, 'cut-win.txt'), o.cut)
  const driver = path.join(root, 'driver.sh')
  const fn = (file: string, name: string): string => `eval "$(sed -n '/^${name}() {/,/^}/p' "${slash(path.join(REPO, file))}")"`
  writeFileSync(
    driver,
    [
      'set -euo pipefail',
      `ROOT_DIR="${slash(REPO)}"`,
      `FAILED_STORE="${slash(store)}"`,
      `FAILED_TOOL="${slash(path.join(REPO, 'scripts', 'prepush-failed.mjs'))}"`,
      `LOG_DIR="${slash(logDir)}"`,
      'HEAD_SHA=abc123',
      'declare -A END=() ABORTED=() FAILED=() GREEN_TREE_OF=() GREEN_FOCUS_OF=() FOCUS_OF=() REUSED_OF=()',
      'cap_tail_left() { return 0; }',
      'cap_bounded() { "$@"; }',
      'cap_clear_owed() { :; }',
      fn('.lefthook-scripts/prepush-focus.sh', 'focus_record_failure'),
      fn('.lefthook-scripts/prepush-focus.sh', 'focus_clear'),
      fn('.lefthook-scripts/prepush-focus.sh', 'focus_settle'),
      fn('.lefthook-scripts/run-all-checks.sh', 'record_leg_outcome'),
      'END[tests]=1',
      o.failed === true ? 'FAILED[tests]=1' : ':',
      o.focus !== null ? `FOCUS_OF[tests]="${slash(focusFile)}"` : ':',
      o.reused !== null ? `REUSED_OF[tests]="${slash(reusedFile)}"` : ':',
      'record_leg_outcome tests win',
      'echo "driver done"',
      '',
    ].join('\n'),
  )
  const run = spawnSyncOwned(GIT_BASH, [slash(driver)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: root, returnOnTimeout: true })
  const text = existsSync(store) ? readFileSync(store, 'utf8') : '{}'
  return { out: `${run.stdout}${run.stderr}`, store: JSON.parse(text), status: run.status }
}

describe.skipIf(!bashHasArrays)('record_leg_outcome after a leg', () => {
  it('a green leg keeps a failed file the time budget put off, and says so', () => {
    const r = runOutcome({ recorded: ['tests/failed.test.ts'], focus: ['tests/guards/a.test.ts'], reused: null, cut: null })
    expect(r.store.win).toEqual({ sha: 'abc123', files: ['tests/failed.test.ts'] })
    expect(r.out).toContain('pre-push: kept 1 failed test file(s) in the win record, they did not run this push: tests/failed.test.ts')
    expect(r.out).toContain('driver done')
  })

  it('a green leg that ran the failed file clears the record', () => {
    const r = runOutcome({ recorded: ['tests/failed.test.ts'], focus: ['tests/guards/a.test.ts', 'tests/failed.test.ts'], reused: null, cut: null })
    expect(r.store.win).toBeUndefined()
    expect(r.out).not.toContain('kept')
  })

  it('a failed file that was already green on this tree counts as run', () => {
    const r = runOutcome({ recorded: ['tests/failed.test.ts'], focus: [], reused: ['tests/failed.test.ts'], cut: null })
    expect(r.store.win).toBeUndefined()
  })

  it('a full leg, with no focus list, ran every file and clears the record', () => {
    const r = runOutcome({ recorded: ['tests/failed.test.ts'], focus: null, reused: null, cut: null })
    expect(r.store.win).toBeUndefined()
  })

  it('a leg whose wall-clock deadline cut files keeps the whole record, even for a file in its list', () => {
    const r = runOutcome({ recorded: ['tests/failed.test.ts'], focus: ['tests/failed.test.ts'], reused: null, cut: 'pre-push: cut by the deadline\n' })
    expect(r.store.win).toEqual({ sha: 'abc123', files: ['tests/failed.test.ts'] })
  })
})

// Provenance: HAND-DERIVED. The stubs stand in for the selection and the green filter; the real start_suite_leg is the code under test, and which reused list the second selection is given is read off the log the stub writes.
function runPlanning(opts: { reusedByFirstFilter: string[]; stopOnSecondSelection?: boolean }): { log: string[]; out: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'tg-leg-plan-'))
  roots.push(root)
  const logDir = path.join(root, 'log')
  mkdirSync(logDir)
  const focusFile = path.join(root, 'focus.txt')
  const calls = path.join(root, 'calls.txt')
  const driver = path.join(root, 'driver.sh')
  const fn = (file: string, name: string): string => `eval "$(sed -n '/^${name}() {/,/^}/p' "${slash(path.join(REPO, file))}")"`
  writeFileSync(
    driver,
    [
      'set -euo pipefail',
      `ROOT_DIR="${slash(REPO)}"`,
      `LOG_DIR="${slash(logDir)}"`,
      `HARD_FLAG="${slash(path.join(root, 'no-such-flag'))}"`,
      'CAP_STOP_RC=75',
      'declare -A START=() END=() GREEN_TREE_OF=() GREEN_FOCUS_OF=() FOCUS_OF=() REUSED_OF=()',
      'DECIDES=0',
      'focus_decide() {',
      '  DECIDES=$((DECIDES + 1))',
      `  echo "decide \${DECIDES} reused=\${FOCUS_REUSED:-none}" >>"${slash(calls)}"`,
      `  FOCUS_FILE="${slash(focusFile)}"; FOCUS_NOTE="note"; FOCUS_DEFERRED=""; FOCUS_PLAN=""; FOCUS_STOPPED=""`,
      '  echo "tests/a.test.ts" >"$FOCUS_FILE"',
      opts.stopOnSecondSelection === true ? '  if (( DECIDES == 2 )); then FOCUS_STOPPED=1; fi' : '  :',
      '}',
      'FILTERS=0',
      'cap_run_stoppable() {',
      '  FILTERS=$((FILTERS + 1))',
      '  local out=""',
      '  while (( $# )); do if [[ "$1" == "--reused-out" ]]; then out="$2"; fi; shift; done',
      opts.reusedByFirstFilter.length > 0
        ? `  if (( FILTERS == 1 )); then echo "${opts.reusedByFirstFilter.join(' ')}" >"$out"; else : >"$out"; fi`
        : '  : >"$out"',
      '}',
      'cap_planning_stopped() { echo "planning stopped for $1"; }',
      'run_check() { local name=$1; shift; echo "run_check $name"; }',
      fn('.lefthook-scripts/run-all-checks.sh', 'start_suite_leg'),
      'start_suite_leg tests win run-test.sh',
      'echo "driver done"',
      '',
    ].join('\n'),
  )
  const run = spawnSyncOwned(GIT_BASH, [slash(driver)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: root, returnOnTimeout: true })
  return {
    log: existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((l) => l !== '') : [],
    out: `${run.stdout}${run.stderr}`,
  }
}

describe.skipIf(!bashHasArrays)('start_suite_leg planning around reused guards', () => {
  it('plans again without the files the first filter found green, so their time goes to other tests', () => {
    const r = runPlanning({ reusedByFirstFilter: ['tests/guards/g.test.ts'] })
    expect(r.log).toEqual(['decide 1 reused=none', expect.stringMatching(/^decide 2 reused=.*reused-win\.txt$/)])
    expect(r.out).toContain('run_check tests')
  })

  it('plans once when the filter found nothing green', () => {
    const r = runPlanning({ reusedByFirstFilter: [] })
    expect(r.log).toEqual(['decide 1 reused=none'])
    expect(r.out).toContain('run_check tests')
  })

  it('does not start the leg when the stop falls during the second selection', () => {
    const r = runPlanning({ reusedByFirstFilter: ['tests/guards/g.test.ts'], stopOnSecondSelection: true })
    expect(r.out).toContain('planning stopped for win')
    expect(r.out).not.toContain('run_check')
  })
})
