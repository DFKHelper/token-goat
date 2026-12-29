// A failing test must stay visible when the output of a test run is shortened (w461). Fixture provenance: the Go lines follow `go help test` and `go doc testing` (FORMAT-DERIVED: `--- FAIL: TestName (0.00s)`, `FAIL<tab>pkg<tab>0.003s`, `ok<tab>pkg<tab>0.003s`, `?<tab>pkg<tab>[no test files]`, and `go test -json` events `{"Action":"run","Package":..}` per cmd/test2json), the Jest lines follow jest-reporters (`FAIL path`, `  ● Suite › test`) as already used in tests/tool_filters_test_runners.test.ts (HAND-DERIVED from that file). The counts and the filler lines are HAND-DERIVED.

import { describe, expect, it } from 'vitest'

import { goTestFilter, jestFilter } from '../src/tool_filters/index.js'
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
