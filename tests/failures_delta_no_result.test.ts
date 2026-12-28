import * as fs from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { makeBundleProject, runBundle } from './helpers/bundle.js'

// Provenance: HAND-DERIVED. The inputs are written by hand; "--- FAIL:" is the go test failure line and "5 passed" the pytest summary words.
const FAILING = '--- FAIL: TestAlpha (0.00s)\n    alpha_test.go:9: boom\nFAIL\n'
const NO_RESULT = 'the build step ran out of memory\nkilled\n'
const PASSING_UNKNOWN_RUNNER = '5 passed in 0.12s\n'

const tp = makeBundleProject('tg-failures-noresult-')
fs.writeFileSync(`${tp.project}/package.json`, '{"name":"scratch"}\n')
afterAll(() => fs.rmSync(tp.root, { recursive: true, force: true }))

function delta(input: string, key: string) {
  return runBundle(['failures', '--delta', '--key', key], { cwd: tp.project, env: tp.env, input, timeout: 60000 })
}

// Provenance (FORMAT-DERIVED, fetched with gh api on 2026-12-28): RSpec rspec-core/lib/rspec/core/notifications.rb totals_line at rspec/rspec@fbd7f67a44f1 ("N examples, M failures" plus ", N error(s) occurred outside of examples"), Minitest lib/minitest.rb at minitest/minitest@80ec90bbd9cc ("%d runs, %d assertions, %d failures, %d errors, %d skips"), swift-corelibs-xctest Sources/XCTest/Private/PrintObserver.swift at swiftlang/swift-corelibs-xctest@4361bfb6eeb3 ("Executed N test(s), with F failure(s) (U unexpected)", singular "failure" at one), Surefire TestSetStats.java at apache/maven-surefire@a677f67b54d5 (constants "Tests run: ", "Failures: ", "Errors: "). UNVERIFIED against source: the Surefire "Skipped" and "BUILD SUCCESS"/"BUILD FAILURE" lines, which come from Maven itself and were not fetched.
const RUNNER_PASSES: Array<[string, string]> = [
  ['rspec', 'Finished in 0.01 seconds (files took 0.1 seconds to load)\n3 examples, 0 failures\n'],
  ['maven', '[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n'],
  ['minitest', '3 runs, 3 assertions, 0 failures, 0 errors, 0 skips\n'],
  ['xctest', 'Executed 3 tests, with 0 failures (0 unexpected) in 0.004 (0.006) seconds\n'],
]
const RUNNER_FAILS: Array<[string, string]> = [
  ['rspec', '3 examples, 2 failures\n'],
  ['maven', '[ERROR] Tests run: 3, Failures: 2, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE\n'],
  ['minitest', '3 runs, 3 assertions, 2 failures, 0 errors, 0 skips\n'],
  ['xctest', 'Executed 3 tests, with 2 failures (0 unexpected) in 0.004 (0.006) seconds\n'],
]

describe('failures --delta with a passing run of a runner that prints its own summary', () => {
  it.each(RUNNER_PASSES)('takes a passing %s run as a result', (name, text) => {
    expect(delta(text, `pass-${name}`).status).toBe(0)
  })
  it.each(RUNNER_FAILS)('does not take a failing %s summary as a passing result', (name, text) => {
    delta(text, `fail-${name}`)
    const r = delta(text, `fail-${name}`)
    expect(r.stdout).not.toMatch(/Newly fixed \([1-9]/)
    expect(r.stdout + r.stderr).toMatch(/no test result|Still failing|Newly failing \(0\)/)
  })
})

// Provenance: HAND-DERIVED from the passing rows above: a good line of one class or crate, then the failing total the same tool prints last. The RSpec wording is checked against notifications.rb named above. The failure parser reads no failure in these, so the run is a result only if it holds a passing line and no failing one.
const MIXED_FAILS: Array<[string, string]> = [
  ['maven-plain', 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s - in AlphaTest\nTests run: 3, Failures: 1, Errors: 0, Skipped: 0\n'],
  ['maven-info-prefix', '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0\n[INFO] Tests run: 3, Failures: 0, Errors: 2, Skipped: 0\n'],
  ['go', 'ok  \tpkg/a\t0.01s\nFAIL\tpkg/b\t0.01s\n'],
  ['maven-build-success-only', '[INFO] BUILD SUCCESS\n'],
  ['rspec-load-error', '3 examples, 0 failures\nerrors occurred outside of examples\n'],
]
// The failure parser reads these as failures, so they keep the answer they had: a failing summary, never "fixed".
const PARSED_FAILS: Array<[string, string]> = [
  ['maven', '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s - in AlphaTest\n[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\n'],
  ['xctest', 'Executed 2 tests, with 0 failures (0 unexpected) in 0.001 (0.002) seconds\nExecuted 3 tests, with 1 failure (0 unexpected) in 0.004 (0.006) seconds\n'],
  ['unittest', 'Ran 3 tests in 0.001s\n\nFAILED (failures=1)\n'],
  ['cargo', 'test result: ok. 2 passed; 0 failed; 0 ignored\ntest result: FAILED. 1 passed; 1 failed; 0 ignored\n'],
  ['rspec-load-error', 'Finished in 0.01 seconds\n0 examples, 0 failures, 1 error occurred outside of examples\n'],
]
const MIXED_PASSES: Array<[string, string]> = [
  ['maven several classes', '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s - in AlphaTest\n[INFO] Tests run: 1, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s - in BetaTest\n[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n'],
  ['test name with failed', 'test_failed_login ... ok\ntest result: ok. 4 passed; 0 failed; 0 ignored\n'],
]

describe('failures --delta never takes a run with a failing summary line as passing', () => {
  it.each(MIXED_FAILS)('keeps the baseline for %s', (name, text) => {
    expect(delta(FAILING, `mixed-${name}`).status).toBe(0)
    const r = delta(text, `mixed-${name}`)
    expect(r.stdout).not.toMatch(/Newly fixed \([1-9]/)
    expect(r.stderr).toContain('no test result')
  })
  it.each(PARSED_FAILS)('does not call a parsed failing %s run fixed', (name, text) => {
    delta(text, `parsed-${name}`)
    const r = delta(text, `parsed-${name}`)
    expect(r.stdout).not.toMatch(/Newly fixed \([1-9]/)
    expect(r.stdout).toContain('Still failing')
  })
  it.each(MIXED_PASSES)('still takes %s as a result', (name, text) => {
    const key = `mixedpass-${name.replaceAll(' ', '-')}`
    expect(delta(FAILING, key).status).toBe(0)
    const r = delta(text, key)
    expect(r.stdout).toContain('Newly fixed (1)')
  })
})

describe('failures --delta with an input holding no test result', () => {
  it('says so, exits 1 and keeps the saved baseline', () => {
    expect(delta(FAILING, 'k1').status).toBe(0)
    const none = delta(NO_RESULT, 'k1')
    expect(none.status).toBe(1)
    expect(none.stderr).toContain('no test result')
    const again = delta(FAILING, 'k1')
    expect(again.stdout).toContain('Still failing (unchanged): 1')
    expect(again.stdout).not.toContain('No baseline yet')
  })

  it('counts a passing run of an unknown runner as a result and saves it', () => {
    expect(delta(FAILING, 'k2').status).toBe(0)
    const pass = delta(PASSING_UNKNOWN_RUNNER, 'k2')
    expect(pass.status).toBe(0)
    expect(pass.stdout).toContain('Newly fixed (1)')
  })
})
