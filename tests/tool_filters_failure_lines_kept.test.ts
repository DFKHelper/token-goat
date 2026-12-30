// A failing test must stay visible when the output of a test run is shortened (w461). Fixture provenance: the Go lines follow `go help test` and `go doc testing` (FORMAT-DERIVED: `--- FAIL: TestName (0.00s)`, `FAIL<tab>pkg<tab>0.003s`, `ok<tab>pkg<tab>0.003s`, `?<tab>pkg<tab>[no test files]`, and `go test -json` events `{"Action":"run","Package":..}` per cmd/test2json), the Jest lines follow jest-reporters (`FAIL path`, `  ● Suite › test`) as already used in tests/tool_filters_test_runners.test.ts (HAND-DERIVED from that file). The counts and the filler lines are HAND-DERIVED.

import { describe, expect, it } from 'vitest'

import { dotnetFilter, goTestFilter, jestFilter, pytestFilter } from '../src/tool_filters/index.js'
import { truncateMiddleSmart } from '../src/tool_filters/helpers.js'

const CAP = { maxLines: 200 }

// Distinct letters per index so the shared line-dedupe step cannot fold the filler before the cap sees it.
function word(i: number): string {
  let s = ''
  let n = i
  do {
    s = String.fromCharCode(97 + (n % 26)) + s
    n = Math.floor(n / 26)
  } while (n > 0)
  return s
}

function okPackages(from: number, to: number): string[] {
  const out: string[] = []
  for (let i = from; i < to; i++) out.push(`ok  \texample.com/mod/${word(i)}pkg\t0.0${i % 10}s`)
  return out
}

describe('Go failure kept inside a long run', () => {
  const failing = [
    '--- FAIL: TestSum (0.00s)',
    '    sum_test.go:14: got 3, want 4',
    'FAIL',
    'FAIL\texample.com/mod/pkgmid\t0.003s',
  ]

  it('keeps the failing test and its message between 250 passing packages', () => {
    const text = [...okPackages(0, 30), ...failing, ...okPackages(30, 250)].join('\n')
    const result = goTestFilter.apply(text, '', 1, ['go', 'test', './...'], CAP)
    expect(result.text).toContain('--- FAIL: TestSum')
    expect(result.text).toContain('sum_test.go:14: got 3, want 4')
    expect(result.text).toContain('FAIL\texample.com/mod/pkgmid')
  })

  it('keeps the Go failure lines when only the generic line cap acts on them', () => {
    const filler = Array.from({ length: 300 }, (_, i) => `filler line ${i}`)
    const lines = [...filler.slice(0, 150), ...failing, ...filler.slice(150)]
    const kept = truncateMiddleSmart(lines, 200).join('\n')
    expect(kept).toContain('--- FAIL: TestSum')
    expect(kept).toContain('FAIL\texample.com/mod/pkgmid')
  })

  it('folds passing and no-test packages of a long run into a count', () => {
    const lines = [...okPackages(0, 250), '?   \texample.com/mod/cmd\t[no test files]']
    const result = goTestFilter.apply(lines.join('\n'), '', 0, ['go', 'test', './...'], CAP)
    expect(result.text.split('\n').length).toBeLessThan(20)
    expect(result.text).toContain('250 packages passed')
    expect(result.text).not.toContain(`example.com/mod/${word(100)}pkg`)
  })

  it('does not treat a lower-case prose line saying fail as a signal', () => {
    const filler = Array.from({ length: 300 }, (_, i) => `filler line ${i}`)
    filler[150] = 'tests that fail are retried by the harness'
    const kept = truncateMiddleSmart(filler, 200).join('\n')
    expect(kept).not.toContain('tests that fail are retried')
  })

  it('passes a go test -json run of 300 events through whole', () => {
    const events = Array.from({ length: 300 }, (_, i) =>
      JSON.stringify({ Action: i % 2 ? 'pass' : 'run', Package: 'example.com/mod', Test: `TestN${i}` }),
    )
    const text = events.join('\n')
    const result = goTestFilter.apply(text, '', 0, ['go', 'test', '-json', './...'], CAP)
    expect(result.text).toBe(text)
  })

  // HAND-DERIVED from Go's flag package rules (https://pkg.go.dev/flag): `--json` and `-json=true` equal `-json`; `-json=false` is off; arguments after `-args` belong to the test binary.
  const events = Array.from({ length: 300 }, (_, i) => JSON.stringify({ Action: i % 2 ? 'pass' : 'run', Package: 'example.com/mod', Test: `TestN${i}` })).join('\n')
  it.each([
    [['go', 'test', '--json', './...'], true],
    [['go', 'test', '-json=true', './...'], true],
    [['go', 'test', '-json=false', './...'], false],
    [['go', 'test', './...', '-args', '-json'], false],
  ])('go test argv %j passes whole: %s', (argv, whole) => {
    const result = goTestFilter.apply(events, '', 0, argv, CAP)
    expect(result.text === events).toBe(whole)
  })
})

describe('Jest failure kept inside long output', () => {
  it('keeps the failing test name in the middle of more than 200 kept lines', () => {
    const noise = (a: number, b: number): string[] => {
      const out: string[] = []
      for (let i = a; i < b; i++) out.push(`build step ${word(i)} finished`)
      return out
    }
    const text = [
      ...noise(0, 30),
      'FAIL src/sum.test.ts',
      '  ● Sum › adds two numbers',
      '',
      '    expect(received).toBe(expected)',
      '',
      ...noise(30, 260),
      'Tests:       1 failed, 3 total',
    ].join('\n')
    const result = jestFilter.apply(text, '', 1, ['jest'], CAP)
    expect(result.text).toContain('FAIL src/sum.test.ts')
    expect(result.text).toContain('● Sum › adds two numbers')
  })
})

// Provenance (FORMAT-DERIVED): the session header and `=== FAILURES ===` layout are the pytest output shown at https://docs.pytest.org/en/stable/how-to/output.html and in tests/tool_filters_pytest_gotest.test.ts; the printed `collecting data...` and `rootdir: x` lines are HAND-DERIVED captured stdout of a failing test.
describe('pytest failure section', () => {
  const text = [
    '============================= test session starts ==============================',
    'platform linux -- Python 3.12.1, pytest-8.0.0, pluggy-1.4.0',
    'rootdir: /work/proj',
    'collecting ... collected 1 item',
    '',
    'tests/test_a.py F                                                        [100%]',
    '',
    '=================================== FAILURES ===================================',
    '____________________________________ test_a ____________________________________',
    '    def test_a():',
    '>       assert False',
    'E       assert False',
    '------------------------------ Captured stdout call ------------------------------',
    'collecting data...',
    'rootdir: x',
    '=========================== short test summary info ============================',
    'FAILED tests/test_a.py::test_a - assert False',
    '============================== 1 failed in 0.05s ===============================',
  ].join('\n')

  it('keeps a printed collecting and rootdir line inside a failure, still drops the header ones', () => {
    const result = pytestFilter.apply(text, '', 1, ['pytest'])
    expect(result.text).toContain('collecting data...')
    expect(result.text).toContain('rootdir: x')
    expect(result.text).not.toContain('rootdir: /work/proj')
    expect(result.text).not.toContain('platform linux')
    expect(result.text).not.toContain('collecting ... collected')
  })
})

// Provenance (FORMAT-DERIVED): the vstest console logger prints a real result as `  Passed <name> [<duration>]` and `  Failed <name> [<duration>]` (the same shape tests/tool_filters_stack_traces.test.ts feeds the filter); the printed `Passed 3 of 4 checks` line is HAND-DERIVED test output with no duration.
describe('.NET failure block', () => {
  const text = [
    'Failed Svc.Tests.Checks [5 ms]',
    '  Error Message:',
    '   Assert.True() Failure',
    '  Standard Output Messages:',
    ' Passed 3 of 4 checks',
    ' the fourth check printed a note',
    '  Passed Svc.Tests.Other [3 ms]',
    'Total tests: 2',
    '     Passed: 1',
    '     Failed: 1',
  ].join('\n')

  it('keeps a printed Passed line that has no duration and does not count it', () => {
    const result = dotnetFilter.apply(text, '', 1, ['dotnet', 'test'])
    expect(result.text).toContain(' Passed 3 of 4 checks')
    expect(result.text).toContain('the fourth check printed a note')
    expect(result.text).toContain('collapsed 1 passed test lines')
    expect(result.text).not.toContain('Svc.Tests.Other')
  })

  it('still collapses a passing result line with its duration outside any failure', () => {
    const passing = ['  Passed Svc.Tests.A [1 ms]', '  Passed Svc.Tests.B [< 1 ms]', 'Passed!  - Failed: 0, Passed: 2'].join('\n')
    const result = dotnetFilter.apply(passing, '', 0, ['dotnet', 'test'])
    expect(result.text).toContain('collapsed 2 passed test lines')
  })
})

// Provenance (FORMAT-DERIVED): Jest prints `FAIL <path>` then `  ● <suite> › <test>` blocks and, with --verbose, a repeated column-0 `Failures:` section after a blank line (the shape tests/tool_filters_test_runners.test.ts already feeds jestFilter); the printed pass-looking and `Failures:` lines inside the failure are HAND-DERIVED test output.
describe('Jest fail block stays open across blank lines', () => {
  const failing = [
    'FAIL src/a.test.js',
    '  ● suite › case',
    '',
    '    expected 1 received 2',
    '',
    '  ✓ looks like a pass but is printed output',
    '',
    '    Failures:',
    '    detail after a printed Failures line',
  ]

  it('keeps a pass-looking line after a blank line inside a failure and does not count it', () => {
    const text = [...failing, 'PASS src/b.test.js', 'Tests: 1 failed, 1 passed'].join('\n')
    const result = jestFilter.apply(text, '', 1, ['jest'])
    expect(result.text).toContain('✓ looks like a pass but is printed output')
    expect(result.text).toContain('detail after a printed Failures line')
    expect(result.text).toContain('    Failures:')
    expect(result.text).toContain('Tests: 1 failed, 1 passed')
  })

  it('still folds and counts real PASS files after the failing file block', () => {
    const text = [...failing, '', 'PASS src/b.test.js', 'PASS src/c.test.js', 'Tests: 1 failed, 2 passed'].join('\n')
    const result = jestFilter.apply(text, '', 1, ['jest'])
    expect(result.text).not.toContain('src/b.test.js')
    expect(result.text).toContain('collapsed 2 PASS files')
  })

  it('still drops the duplicate column-0 Failures section after a blank line', () => {
    const text = ['FAIL src/a.test.js', '  ● suite › case', '', 'Failures:', '  1. suite case repeated body', '', 'Tests: 1 failed'].join('\n')
    const result = jestFilter.apply(text, '', 1, ['jest'])
    expect(result.text).not.toContain('repeated body')
    expect(result.text).toContain('Tests: 1 failed')
  })
})
