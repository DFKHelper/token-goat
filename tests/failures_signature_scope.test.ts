import { describe, expect, it } from 'vitest'

import { computeFailureDelta, extractFailures, failureSignatures } from '../src/failures.js'

// Provenance: pytest rows are FORMAT-DERIVED from the captured run tests/fixtures/tool_output/pytest-9.0.3-run-failing.txt (CAPTURE): `___ name ___` headers under `=== FAILURES ===` and `FAILED path::name - message` rows under the short test summary, with the path in the row. Go rows are HAND-DERIVED from CAPTURE_GO_V_PARALLEL_MIXED in tests/fixtures/go_test_real_captures.ts: its `FAIL\texample.test/m/d\t0.094s` line closes a package, and two packages are run one after the other.
const pytestRun = (rows: Array<{ header: string; id: string }>): string =>
  [
    '=== FAILURES ===',
    ...rows.flatMap((r) => [`___ ${r.header} ___`, `E   AssertionError in ${r.header}`, '']),
    '=== short test summary info ===',
    ...rows.map((r) => `FAILED ${r.id} - AssertionError`),
    `=== ${rows.length} failed in 0.1s ===`,
  ].join('\n')

const sigs = (text: string): string[] => failureSignatures(extractFailures(text))

describe('failure signatures tell tests of one name apart', () => {
  it('reports a new failure when the same pytest name fails in another file', () => {
    const before = sigs(pytestRun([{ header: 'test_load', id: 'a/test_a.py::test_load' }]))
    const after = sigs(pytestRun([{ header: 'test_load', id: 'b/test_b.py::test_load' }]))
    const delta = computeFailureDelta(before, after)
    expect(delta.newlyFailing).toEqual(['b/test_b.py::test_load'])
    expect(delta.newlyFixed).toEqual(['a/test_a.py::test_load'])
    expect(delta.stillFailing).toEqual([])
  })

  it('keeps two same-named failures of one run as two signatures, in order', () => {
    const run = pytestRun([
      { header: 'test_load', id: 'a/test_a.py::test_load' },
      { header: 'test_load', id: 'b/test_b.py::test_load' },
    ])
    expect(sigs(run)).toEqual(['a/test_a.py::test_load', 'b/test_b.py::test_load'])
  })

  it('uses the path of a parametrised name and of a class method', () => {
    const run = pytestRun([
      { header: 'test_x[a b_c]', id: 't/test_p.py::test_x[a b_c]' },
      { header: 'TestC.test_m', id: 't/test_c.py::TestC::test_m' },
    ])
    expect(sigs(run)).toEqual(['t/test_p.py::test_x[a b_c]', 't/test_c.py::TestC.test_m'])
  })

  it('keeps the bare name when pytest printed no summary row for it', () => {
    const run = ['=== FAILURES ===', '___ test_solo ___', 'E boom', '=== 1 failed in 0.1s ==='].join('\n')
    expect(sigs(run)).toEqual(['test_solo'])
  })

  const goPackages = (pkgs: string[]): string =>
    pkgs
      .flatMap((p) => ['=== RUN   TestSame', '    s_test.go:6: reason', '--- FAIL: TestSame (0.00s)', 'FAIL', `FAIL\t${p}\t0.012s`])
      .join('\n')

  it('uses the Go package line to tell TestSame in two packages apart', () => {
    const both = sigs(goPackages(['example.test/m/a', 'example.test/m/b']))
    expect(both).toEqual(['example.test/m/a::TestSame', 'example.test/m/b::TestSame'])
    const delta = computeFailureDelta(sigs(goPackages(['example.test/m/a'])), both)
    expect(delta.newlyFailing).toEqual(['example.test/m/b::TestSame'])
    expect(delta.stillFailing).toEqual(['example.test/m/a::TestSame'])
  })
})

describe('a state file saved before signatures carried a path', () => {
  it('does not make a failure that is still failing look new, and does not call it fixed', () => {
    const delta = computeFailureDelta(['test_load'], ['a/test_a.py::test_load'])
    expect(delta.newlyFailing).toEqual([])
    expect(delta.newlyFixed).toEqual([])
    expect(delta.stillFailing).toEqual(['a/test_a.py::test_load'])
  })

  it('spends one old bare name on one current failure, so a second file is new', () => {
    const delta = computeFailureDelta(['test_load'], ['a/test_a.py::test_load', 'b/test_b.py::test_load'])
    expect(delta.stillFailing).toEqual(['a/test_a.py::test_load'])
    expect(delta.newlyFailing).toEqual(['b/test_b.py::test_load'])
  })

  it('still calls an old bare name fixed once nothing of that name fails', () => {
    const delta = computeFailureDelta(['test_gone', 'test_load'], ['a/test_a.py::test_load'])
    expect(delta.newlyFixed).toEqual(['test_gone'])
    expect(delta.stillFailing).toEqual(['a/test_a.py::test_load'])
  })
})
