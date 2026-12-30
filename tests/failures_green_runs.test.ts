import { describe, expect, it } from 'vitest'

import { extractFailures, formatFailuresText, getFailureCount } from '../src/failures.js'

// Provenance: FORMAT-DERIVED. The cargo line is written by rust-lang/rust library/test/src/formatters/pretty.rs lines 281 and 291 ("test result: " then ". {} passed; {} failed; {} ignored; {} measured; {} filtered out"). The dotnet line is the TestRunSummary string in microsoft/vstest src/vstest.console/Resources/Resources.resx line 795 ("{0} - Failed: {1}, Passed: {2}, Skipped: {3}, Total: {4}, Duration: {5}"). The deno line is denoland/deno cli/tools/test/reporters/common.rs lines 340 and 360 ("{} passed{} | {} failed{}" after a status of ok or FAILED). Read from the default branches on 2026-12-29.
describe('a green run is not a failure', () => {
  const green: Array<[string, string]> = [
    ['cargo', ['running 2 tests', 'test a ... ok', 'test b ... ok', '', 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s', ''].join('\n')],
    ['dotnet', 'Passed!  - Failed: 0, Passed: 12, Skipped: 0, Total: 12, Duration: 40 ms\n'],
    ['dotnet bare', 'Failed: 0, Passed: 12\n'],
    ['counts without commas (HAND-DERIVED)', 'Failures: 0 Errors: 0\n'],
    ['deno', 'ok | 3 passed | 0 failed (12ms)\n'],
  ]
  for (const [name, text] of green) {
    it(`reports no failure for ${name}`, () => {
      const result = extractFailures(text)
      expect(getFailureCount(result)).toBe(0)
      expect(formatFailuresText(result)).toBe('No failures found.')
    })
  }
})

describe('a failing run still reports its failure', () => {
  const red: Array<[string, string, number]> = [
    ['cargo result line alone', 'test result: FAILED. 1 passed; 1 failed; 0 ignored\n', 1],
    ['dotnet ten', 'Failed!  - Failed: 10, Passed: 2, Skipped: 0, Total: 12\n', 1],
    ['dotnet twenty', 'Failed: 20, Passed: 2\n', 1],
    ['deno twenty', 'FAILED | 3 passed | 20 failed (12ms)\n', 1],
    ['no summary, one error', 'compiling\nERROR: could not open database\ndone\n', 1],
    // HAND-DERIVED rows: a zero count must not hide another count, a hex code or a message on the same line.
    ['zero failed, three errors', '0 failed, 3 errors\n', 1],
    ['zero failed, errors named first', 'Failed: 0, Errors: 3\n', 1],
    ['a hex error code', 'Error: 0x80070005 access denied\n', 1],
    ['a message that starts with zero', 'error: 0 files matched the pattern\n', 1],
    ['zero beside a real error', 'test result: ok. 2 passed; 0 failed\nERROR: disk full\n', 1],
  ]
  for (const [name, text, count] of red) {
    it(`still reports ${name}`, () => {
      expect(getFailureCount(extractFailures(text))).toBe(count)
    })
  }

  it('counts one failed crate among several as one failure', () => {
    const text = [
      'test result: ok. 3 passed; 0 failed; 0 ignored',
      'test crate_b::broken ... FAILED',
      '',
      'failures:',
      '',
      '---- crate_b::broken stdout ----',
      "thread 'crate_b::broken' panicked at src/lib.rs:3:9:",
      'boom',
      '',
      'test result: FAILED. 1 passed; 1 failed; 0 ignored',
      'test result: ok. 4 passed; 0 failed; 0 ignored',
    ].join('\n')
    const result = extractFailures(text)
    expect(result.runner).toBe('cargo')
    expect(result.blocks.map((b) => b.name)).toEqual(['crate_b::broken'])
    expect(result.blocks[0]!.body).toContain('boom')
  })

  it('survives a hostile line without scanning it quadratically', () => {
    const hostile = `ERROR ${'0 '.repeat(100_000)}failed`
    expect(getFailureCount(extractFailures(hostile))).toBe(1)
    expect(getFailureCount(extractFailures(`${'0'.repeat(200_000)} ${'_ '.repeat(100_000)}`))).toBe(0)
  })
})
