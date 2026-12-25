// Runs the real report_failure from run-all-checks.sh over a written log, with the real cap_bounded.
import { spawnSyncOwned } from './helpers/spawn_owned.js'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const GIT_BASH = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const CAP_SCRIPT = fileURLToPath(new URL('../.lefthook-scripts/prepush-cap.sh', import.meta.url))
const RUN_ALL = fileURLToPath(new URL('../.lefthook-scripts/run-all-checks.sh', import.meta.url))
const bashAvailable = process.platform !== 'win32' || existsSync(GIT_BASH)
const slash = (p: string): string => p.replace(/\\/g, '/')
// Bounds a hang only; the driver runs straight through and nothing waits on a clock.
const SPAWN_TIMEOUT_MS = 60_000
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

// Writes `lines` as the failed leg's log, runs report_failure over it, and returns the output and exit status.
function runReport(lines: string[] | null): { out: string; status: number | null } {
  const root = mkdtempSync(path.join(tmpdir(), 'tg-report-failure-'))
  roots.push(root)
  const logDir = path.join(root, 'log')
  mkdirSync(logDir)
  if (lines) writeFileSync(path.join(logDir, 'tests.log'), `${lines.join('\n')}\n`)
  const driver = path.join(root, 'driver.sh')
  writeFileSync(
    driver,
    [
      'PIDS=()',
      'HARD_FLAG=""',
      `D="${slash(root)}"`,
      `ROOT_DIR="${slash(root)}"`,
      `FAILED_STORE="${slash(path.join(root, 'last-failed.json'))}"`,
      `LOG_DIR="${slash(logDir)}"`,
      `source "${slash(CAP_SCRIPT)}"`,
      'set -euo pipefail',
      `eval "$(sed -n '/^report_failure() {/,/^}/p' "${slash(RUN_ALL)}")"`,
      'report_failure tests',
      'echo "driver done"',
      '',
    ].join('\n'),
  )
  const run = spawnSyncOwned(GIT_BASH, [slash(driver)], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, traceDir: root, returnOnTimeout: true })
  return { out: `${run.stdout}${run.stderr}`, status: run.status }
}

const countOf = (text: string, needle: string): number => text.split(needle).length - 1
const numbered = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`)

describe.skipIf(!bashAvailable)('report_failure excerpt on a failed leg', () => {
  // Provenance: HAND-DERIVED. The failure's line is placed by the row, so its place against the tail is known.
  it('prints a failure more than 120 lines above the end of the log, once, with a gap line', () => {
    const lines = [...numbered('ok', 10), 'FAIL tests/hidden.test.ts > the hidden failure', ...numbered('late', 390)]
    const { out, status } = runReport(lines)
    expect(countOf(out, 'FAIL tests/hidden.test.ts > the hidden failure')).toBe(1)
    expect(out).toMatch(/151 lines not shown/)
    expect(out).toContain('late 390')
    expect(status).toBe(0)
  })

  it('prints a failure inside the last 120 lines exactly once, with no gap line', () => {
    const lines = [...numbered('ok', 150), 'FAIL tests/tail.test.ts > the tail failure', ...numbered('late', 30)]
    const { out } = runReport(lines)
    expect(countOf(out, 'FAIL tests/tail.test.ts > the tail failure')).toBe(1)
    expect(out).not.toMatch(/lines not shown/)
  })

  it('prints a short log in full, with the failure once, no gap line and exit 0', () => {
    const { out, status } = runReport(['FAIL tests/short.test.ts > short failure', ...numbered('ok', 50)])
    expect(countOf(out, 'FAIL tests/short.test.ts > short failure')).toBe(1)
    expect(out).not.toMatch(/lines not shown/)
    expect(status).toBe(0)
  })

  // Provenance: HAND-DERIVED. With no failure marker the failure text is unknown, so the head is shown.
  it('shows the head of a long log with no failure marker, then the gap and the tail', () => {
    const { out, status } = runReport(numbered('late', 400))
    expect(out).toContain('late 1\n')
    expect(out).toMatch(/160 lines not shown/)
    expect(out).toContain('late 400')
    expect(status).toBe(0)
  })

  // Provenance: HAND-DERIVED. Pass-marked rows never stand in for the failure.
  it('prints a real FAIL line after 200 passing rows whose names hold killed and deadline', () => {
    const passing = Array.from({ length: 200 }, (_, i) => ` ✓ tests/pass.test.ts > killed deadline row ${i + 1}`)
    const { out, status } = runReport([...passing, 'FAIL tests/real.test.ts > the real failure', ...numbered('late', 390)])
    expect(countOf(out, 'FAIL tests/real.test.ts > the real failure')).toBe(1)
    expect(out).toContain('late 390')
    expect(status).toBe(0)
  })

  // Provenance: HAND-DERIVED. Each failure marker above the tail is listed with its line number.
  it('lists each failure marker above the tail by line number before the window', () => {
    const lines = [...numbered('ok', 5), 'FAIL tests/a.test.ts > first failure', ...numbered('row', 200), '× tests/b.test.ts > second failure', ...numbered('late', 150)]
    const { out, status } = runReport(lines)
    expect(out).toContain('pre-push: 2 failure markers above the tail')
    expect(out).toContain('6: FAIL tests/a.test.ts > first failure')
    expect(out).toContain('207: × tests/b.test.ts > second failure')
    expect(status).toBe(0)
  })

  // Provenance: HAND-DERIVED. The only marker is the loose word deadline, so only the second pattern can find it.
  it('shows a loose-only match above the tail once, with no gap line', () => {
    const { out, status } = runReport(['worker deadline exceeded after 30 s', ...numbered('row', 200)])
    expect(countOf(out, 'worker deadline exceeded after 30 s')).toBe(1)
    expect(out).toContain('row 200')
    expect(out).not.toMatch(/lines not shown/)
    expect(status).toBe(0)
  })

  // Provenance: HAND-DERIVED. No log file was written: the header still names the leg, and no excerpt is invented.
  it('names the failed leg and prints no excerpt when the log file is missing', () => {
    const { out } = runReport(null)
    expect(out).toContain('pre-push: tests FAILED')
    expect(out).not.toMatch(/failure markers|lines not shown/)
  })
})
