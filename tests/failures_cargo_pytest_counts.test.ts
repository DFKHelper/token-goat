import { describe, expect, it } from 'vitest'

import { extractFailures, getFailureCount } from '../src/failures.js'

// Provenance: FORMAT-DERIVED. Cargo rows follow the libtest and rustdoc line shapes described in the Cargo Book (cargo test) and the rustdoc book (documentation tests: `test src/lib.rs - add (line 5) ... FAILED`, and libtest's `test name - should panic ... FAILED` for a should_panic test that did not panic). Pytest rows follow the short test summary shapes in docs.pytest.org (how-to/output, the -r option: `FAILED`, `ERROR`, `SUBFAILED`, `SKIPPED [n] file:line: reason`, `XFAIL`).
describe('cargo failures include doctests and should_panic tests', () => {
  const run = [
    'running 3 tests',
    'test tests::plain ... FAILED',
    'test src/lib.rs - add (line 5) ... FAILED',
    'test tests::must_panic - should panic ... FAILED',
    'test tests::fine ... ok',
    '',
    'failures:',
    '',
    '---- tests::plain stdout ----',
    "thread 'tests::plain' panicked at src/lib.rs:3:9:",
    'plain failure',
    '',
    '---- src/lib.rs - add (line 5) stdout ----',
    'Test executable failed (exit status: 101).',
    'doctest detail',
    '',
    '---- tests::must_panic stdout ----',
    'note: test did not panic as expected',
    '',
    'failures:',
    '    tests::plain',
    '',
    'test result: FAILED. 1 passed; 3 failed; 0 ignored',
    '',
  ].join('\n')

  it('counts all three and keeps each detail with its own name', () => {
    const result = extractFailures(run, { runner: 'cargo' })
    expect(result.blocks.map((b) => b.name)).toEqual(['tests::plain', 'src/lib.rs - add (line 5)', 'tests::must_panic'])
    expect(getFailureCount(result)).toBe(3)
    expect(result.blocks[1]!.body).toContain('doctest detail')
    expect(result.blocks[2]!.body).toContain('did not panic')
  })
})

describe('pytest counts only failing summary rows', () => {
  const run = [
    '=========================== short test summary info ============================',
    'FAILED tests/test_a.py::test_one - assert 1 == 2',
    'ERROR tests/test_b.py::test_two - fixture error',
    'SKIPPED [1] tests/test_c.py:3: not on this platform',
    'XFAIL tests/test_c.py::test_x - known',
    '=================== 1 failed, 1 error, 1 skipped in 0.10s ===================',
    '',
  ].join('\n')

  it('does not count skip rows or the tally', () => {
    const result = extractFailures(run, { runner: 'pytest' })
    expect(getFailureCount(result)).toBe(2)
    expect(result.summaryLines.every((l) => /^(FAILED|ERROR|SUBFAILED) /.test(l))).toBe(true)
  })

  it('counts a subtest failure row', () => {
    const result = extractFailures(['=========================== short test summary info ============================', 'SUBFAILED(i=1) tests/test_a.py::test_one - boom', '=========================== 1 failed in 0.10s ==========================='].join('\n'), { runner: 'pytest' })
    expect(getFailureCount(result)).toBe(1)
  })
})
