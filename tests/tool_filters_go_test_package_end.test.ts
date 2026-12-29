// A `go test -v` test that ends its whole package has no result line; the package result line must not discard the log held for it. Fixtures are CAPTURE rows from go1.27.4, see tests/fixtures/go_test_real_captures.ts.

import { describe, expect, it } from 'vitest'

import { goTestFilter } from '../src/tool_filters/index.js'
import {
  CAPTURE_GO_V_EXIT_THEN_SAME_NAME_PASS,
  CAPTURE_GO_V_PARALLEL_MIXED,
  CAPTURE_GO_V_TWO_PASSING_PACKAGES,
} from './fixtures/go_test_real_captures.js'

const ARGV = ['go', 'test', '-v', './a', './b']

describe('go test -v: a test that ends its package', () => {
  for (const [label, run] of [
    ['compress', (t: string) => goTestFilter.compress(t, '', 1, ARGV)],
    ['apply', (t: string) => goTestFilter.apply(t, '', 1, ARGV).text],
  ] as const) {
    it(`keeps the reason and the package line when the next package passes a test of the same name (${label})`, () => {
      const out = run(CAPTURE_GO_V_EXIT_THEN_SAME_NAME_PASS)
      expect(out).toContain('=== RUN   TestSame')
      expect(out).toContain('a_test.go:10: reason: config file missing')
      expect(out).toContain('fatal: cannot continue')
      expect(out).toContain('FAIL\texample.test/m/a\t0.014s')
      expect(out).toContain('ok  \texample.test/m/b\t0.012s')
      expect(out).not.toContain('b_test.go:6: fine')
    })
  }

  it('prints the held log before the package line, in order', () => {
    const out = goTestFilter.compress(CAPTURE_GO_V_EXIT_THEN_SAME_NAME_PASS, '', 1, ARGV)
    expect(out.indexOf('reason: config file missing')).toBeLessThan(out.indexOf('FAIL\texample.test/m/a'))
  })

  it('still drops the log of every passing test across two passing packages', () => {
    const out = goTestFilter.compress(CAPTURE_GO_V_TWO_PASSING_PACKAGES, '', 0, ['go', 'test', '-v', './b', './e'])
    expect(out).not.toContain('b_test.go')
    expect(out).not.toContain('e_test.go')
    expect(out).not.toMatch(/^=== RUN/m)
    expect(out).toContain('ok  \texample.test/m/b\t0.011s')
    expect(out).toContain('ok  \texample.test/m/e\t0.010s')
    expect(out.split('\n').length).toBeLessThan(8)
  })

  it('keeps the log of the failing test of a parallel run and drops the passing one', () => {
    const out = goTestFilter.compress(CAPTURE_GO_V_PARALLEL_MIXED, '', 1, ['go', 'test', '-v', './d'])
    expect(out).toContain('d_test.go:16: fast fail log')
    expect(out).toContain('d_test.go:17: expected 1, got 2')
    expect(out).toContain('--- FAIL: TestFastFail')
    expect(out).not.toContain('slow pass log')
    expect(out).toContain('FAIL\texample.test/m/d\t0.094s')
  })

  it('passes the json form through untouched, so it has no such loss', () => {
    const json = '{"Action":"output","Package":"p","Test":"T","Output":"reason\\n"}\n{"Action":"fail","Package":"p","Test":"T"}\n'
    expect(goTestFilter.compress(json, '', 1, ['go', 'test', '-json', './a'])).toBe(json.trimEnd())
  })
})
