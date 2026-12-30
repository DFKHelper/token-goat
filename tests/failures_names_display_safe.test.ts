import { describe, expect, it } from 'vitest'

import { computeFailureDelta, extractFailures, formatFailureDeltaText, formatFailuresText } from '../src/failures.js'

const ESC = String.fromCharCode(27)

// HAND-DERIVED: pytest's `___ name ___` header line is the shape tests/failures_pytest_helper_divider.test.ts takes from pytest src/_pytest/_code/code.py; the escape sequence in the name is built here.
const pytestRun = (name: string): string =>
  [
    '=================================== FAILURES ===================================',
    `_______________ ${name} _______________`,
    '',
    '    def test_x():',
    '>       assert 0',
    'E       assert 0',
    '',
    '=========================== short test summary info ============================',
    `FAILED t.py::${name} - assert 0`,
    '============================== 1 failed in 0.01s ===============================',
  ].join('\n')

describe('failure names print display-safe', () => {
  it('escapes an escape sequence in a failing test name in the failure list', () => {
    const text = formatFailuresText(extractFailures(pytestRun(`test_a${ESC}[2Jx`)))
    expect(text).not.toContain(ESC)
  })

  it('escapes an escape sequence in the delta text, with and without a baseline', () => {
    const bad = `t.py::test_a${ESC}[2Jx`
    expect(formatFailureDeltaText(computeFailureDelta(null, [bad]), 'pytest')).not.toContain(ESC)
    expect(formatFailureDeltaText(computeFailureDelta(['other'], [bad]), 'pytest')).not.toContain(ESC)
    expect(formatFailureDeltaText(computeFailureDelta([bad], ['other']), 'pytest')).not.toContain(ESC)
  })

  it('keeps a name holding a newline on one printed line', () => {
    const bad = 'test_a\n+ forged line'
    const text = formatFailureDeltaText(computeFailureDelta(['other'], [bad]), 'pytest')
    expect(text.split('\n').filter((l) => l.trim() === '+ forged line')).toEqual([])
  })

  it('leaves an ordinary name unchanged', () => {
    const text = formatFailureDeltaText(computeFailureDelta(['x'], ['t.py::test_ok[1]']), 'pytest')
    expect(text).toContain('  + t.py::test_ok[1]')
  })
})
