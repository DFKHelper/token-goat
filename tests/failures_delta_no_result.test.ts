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

// Provenance (FORMAT-DERIVED, all four UNVERIFIED: the sources were named from the tools' documented output and not fetched this run): RSpec summary "N examples, M failures" (https://rspec.info/features/3-13/rspec-core/command-line/), Maven Surefire "Tests run: N, Failures: F, Errors: E, Skipped: S" and "BUILD SUCCESS"/"BUILD FAILURE" (https://maven.apache.org/surefire/maven-surefire-plugin/), Minitest "N runs, N assertions, F failures, E errors, S skips" (https://github.com/minitest/minitest), XCTest "Executed N tests, with F failures (U unexpected) in T (T) seconds" (https://developer.apple.com/documentation/xctest).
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
