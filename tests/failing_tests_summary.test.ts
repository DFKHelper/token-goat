// The failing-test summary the commit hook and the pre-push report print above a failed run's whole log.
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { formatFailedTests, parseFailedTests } from '../scripts/test-durations.mjs'

const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const REPO = fileURLToPath(new URL('..', import.meta.url))
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
const slash = (p: string): string => p.replace(/\\/g, '/')
// Bounds a hang only; the driver runs straight through and nothing waits on a clock.
const SPAWN_TIMEOUT_MS = 60_000
const roots: string[] = []

// Provenance: CAPTURE. A real vitest 5.1.1 run with colour on over one failing assertion and one throwing test (tests/fixtures/PROVENANCE.tsv).
const REAL_LOG = readFileSync(path.join(REPO, 'tests/fixtures/vitest_failed_run.txt'), 'utf8')

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('parseFailedTests on a real vitest failure log', () => {
  it('names each failing test with the first error line, colour codes stripped', () => {
    expect(parseFailedTests(REAL_LOG)).toEqual([
      { name: 'sample.test.ts > arithmetic > subtracts wrongly', error: 'AssertionError: expected 2 to be 5 // Object.is equality' },
      { name: 'sample.test.ts > throws at top level', error: 'Error: boom here' },
    ])
  })

  it('formats a count line first, then one line per test', () => {
    const text = formatFailedTests(REAL_LOG)
    expect(text.split('\n')[0]).toBe('2 failing test(s):')
    expect(text).toContain('  sample.test.ts > arithmetic > subtracts wrongly: AssertionError: expected 2 to be 5')
  })

  // Provenance: HAND-DERIVED. 25 FAIL lines against a limit of 20.
  it('names at most the limit, then says how many more', () => {
    const log = Array.from({ length: 25 }, (_, i) => ` FAIL  t${i}.test.ts > case ${i}\nError: e${i}\n`).join('\n')
    const lines = formatFailedTests(log, 20).trimEnd().split('\n')
    expect(lines[0]).toBe('25 failing test(s):')
    expect(lines).toHaveLength(22)
    expect(lines[21]).toBe('  and 5 more')
  })

  // Provenance: HAND-DERIVED.
  it('says nothing for a log with no FAIL line', () => {
    expect(formatFailedTests('npm ERR! something else broke\n')).toBe('')
  })
})

// Builds a scratch checkout holding the real tmp-base.sh, run-guards.sh and test-durations.mjs, and a stand-in for the guard run that writes `log` and exits `rc`.
function runGuards(log: string, rc: number, withTool = true): { out: string; status: number | null } {
  const root = mkdtempSync(path.join(tmpdir(), 'tg-guards-summary-'))
  roots.push(root)
  mkdirSync(path.join(root, '.lefthook-scripts'))
  mkdirSync(path.join(root, 'scripts'))
  copyFileSync(path.join(REPO, '.lefthook-scripts/run-guards.sh'), path.join(root, '.lefthook-scripts/run-guards.sh'))
  copyFileSync(path.join(REPO, '.lefthook-scripts/tmp-base.sh'), path.join(root, '.lefthook-scripts/tmp-base.sh'))
  if (withTool) {
    for (const f of ['test-durations.mjs', 'is-main-module.mjs', 'prepush-graph.mjs']) copyFileSync(path.join(REPO, 'scripts', f), path.join(root, 'scripts', f))
  }
  writeFileSync(path.join(root, 'log.txt'), log)
  writeFileSync(
    path.join(root, 'scripts/prepush-green.mjs'),
    `import { readFileSync } from 'node:fs'\nprocess.stdout.write(readFileSync(${JSON.stringify(slash(path.join(root, 'log.txt')))}, 'utf8'))\nprocess.exit(${rc})\n`,
  )
  const driver = path.join(root, 'driver.sh')
  writeFileSync(driver, ['set -e', `cd "${slash(root)}"`, 'git init -q .', 'bash .lefthook-scripts/run-guards.sh', ''].join('\n'))
  const run = spawnSyncOwned(GIT_BASH, [slash(driver)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: root, returnOnTimeout: true })
  return { out: `${run.stdout}${run.stderr}`, status: run.status }
}

describe.skipIf(!bashAvailable)('run-guards.sh on a failed guard run', () => {
  it('prints the count, the names, the log path, then the whole log, and exits 1', () => {
    const { out, status } = runGuards(REAL_LOG, 1)
    expect(status).toBe(1)
    const count = out.indexOf('2 failing test(s):')
    const name = out.indexOf('sample.test.ts > arithmetic > subtracts wrongly: AssertionError')
    const logPath = out.indexOf('pre-commit: guards FAILED (full output below; log: ')
    const whole = out.indexOf(' RUN ')
    expect(count).toBeGreaterThanOrEqual(0)
    expect(name).toBeGreaterThan(count)
    expect(logPath).toBeGreaterThan(name)
    expect(whole).toBeGreaterThan(logPath)
    // Nothing of the old output is lost: the log's own text follows verbatim.
    expect(out.slice(whole - 1)).toContain(REAL_LOG.slice(REAL_LOG.indexOf(' RUN ') - 1))
  })

  it('prints the whole log and exits 1 when no test name can be read from it', () => {
    const { out, status } = runGuards('npm ERR! the runner died before any test\n', 1)
    expect(status).toBe(1)
    expect(out).not.toContain('failing test(s)')
    expect(out).toContain('pre-commit: guards FAILED (full output below; log: ')
    expect(out).toContain('npm ERR! the runner died before any test')
  })

  it('still prints the whole log and exits 1 when the summary tool is missing', () => {
    const { out, status } = runGuards(REAL_LOG, 1, false)
    expect(status).toBe(1)
    expect(out).toContain('pre-commit: guards FAILED (full output below; log: ')
    expect(out).toContain('Failed Tests 2')
  })

  it('prints only the totals on a passing run', () => {
    const { out, status } = runGuards(' Test Files  1 passed (1)\n      Tests  3 passed (3)\nnoise line\n', 0)
    expect(status).toBe(0)
    expect(out).toContain('Test Files')
    expect(out).not.toContain('noise line')
    expect(out).not.toContain('failing test(s)')
  })
})
