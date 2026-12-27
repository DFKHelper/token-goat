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
