// dart test and flutter test keep the failing test line and the verdict, not only the counters (w197 case 6).

import { describe, expect, it } from 'vitest'

import { DartFilter, FlutterFilter } from '../src/tool_filters/index.js'

// PROVENANCE FORMAT-DERIVED: line shapes from dart-lang/test pkgs/test_core/lib/src/runner/reporter/expanded.dart (`<mm:ss> +<passed> -<failed>: <name> [E]`, `Some tests failed.`); no dart SDK on this machine to capture a run.
const RUN = [
  '00:00 +0: loading test/calc_test.dart',
  '00:01 +1: adds two numbers',
  '00:01 +2: subtracts two numbers',
  '00:01 +3 -1: adds two numbers [E]',
  '  Expected: <5>',
  '    Actual: <4>',
  '  package:test_api  expect',
  '00:01 +3 -1: multiplies',
  '00:02 +4 -1: Some tests failed.',
].join('\n')

describe.each([
  ['dart', new DartFilter(), ['dart', 'test']],
  ['flutter', new FlutterFilter(), ['flutter', 'test']],
])('%s test failures', (_name, filter, argv) => {
  it('keeps every [E] line and the verdict line', () => {
    const out = filter.apply(RUN, '', 1, argv).text
    expect(out).toContain('00:01 +3 -1: adds two numbers [E]')
    expect(out).toContain('Some tests failed.')
  })

  it('still folds the passing progress lines', () => {
    const out = filter.apply(RUN, '', 1, argv).text
    expect(out).not.toContain('00:01 +2: subtracts two numbers')
  })
})
