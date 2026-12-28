/** A changed-number diff, a short hex dump and a --durations=N run keep the rows the command asked for; real captures in tests/fixtures/diff_hex_pytest_captures.ts. */
import { describe, expect, it } from 'vitest'
import { BinaryInspectFilter, DiffFilter } from '../src/tool_filters/shell_file.js'
import { pytestFilter } from '../src/tool_filters/pytest.js'
import { DIFF_PLAIN_80_NUMBERS, DIFF_RQ_80_NUMBERED_FILES, PYTEST_DURATIONS_12, XXD_ELF_65_LINES } from './fixtures/diff_hex_pytest_captures.js'

describe('DiffFilter keeps the numbers a diff changed', () => {
  const f = new DiffFilter()

  it('keeps every changed line of a plain diff of two number lists', () => {
    const rows = DIFF_PLAIN_80_NUMBERS.split('\n').filter(l => /^[<>] \d+$/.test(l))
    expect(rows.length).toBe(160)
    const out = f.compress(DIFF_PLAIN_80_NUMBERS, '', 1, ['diff', 'n_a.txt', 'n_b.txt']).split('\n')
    for (const row of rows) expect(out).toContain(row)
    expect(out.join('\n')).not.toContain('similar')
  })

  it('keeps all 80 numbered file names of diff -rq', () => {
    const rows = DIFF_RQ_80_NUMBERED_FILES.split('\n')
    const out = f.compress(DIFF_RQ_80_NUMBERED_FILES, '', 1, ['diff', '-rq', 'a', 'b']).split('\n')
    for (const row of rows) expect(out).toContain(row)
  })
})

describe('BinaryInspectFilter passes a short hex dump whole', () => {
  const f = new BinaryInspectFilter()
  const rows = XXD_ELF_65_LINES.split('\n')

  it('keeps all 64 lines of a 64-line xxd dump', () => {
    const dump = rows.slice(0, 64).join('\n')
    expect(f.compress(dump, '', 0, ['xxd', '-l', '1024', 'ls']).split('\n')).toEqual(rows.slice(0, 64))
  })

  it('still summarizes a 65-line dump', () => {
    const out = f.compress(XXD_ELF_65_LINES, '', 0, ['xxd', '-l', '1040', 'ls'])
    expect(out).toContain('hex dump of 65 lines')
    expect(out.split('\n').length).toBeLessThan(10)
  })
})

describe('PytestFilter shows the slowest rows the command asked for', () => {
  const slowRows = (out: string): string[] => out.split('\n').filter(l => /^\d+\.\d+s call /.test(l))
  const run = (argv: string[]): string => pytestFilter.compress(PYTEST_DURATIONS_12, '', 0, argv)

  it('shows 12 rows for --durations=12', () => {
    expect(slowRows(run(['pytest', '--durations=12']))).toHaveLength(12)
  })

  it('shows 12 rows for --durations 12 as two words', () => {
    expect(slowRows(run(['pytest', '--durations', '12']))).toHaveLength(12)
  })

  it('shows 5 rows without a number', () => {
    expect(slowRows(run(['pytest']))).toHaveLength(5)
  })

  it('shows at most 25 rows for a larger number', () => {
    const many = PYTEST_DURATIONS_12.split('\n')
    const extra = Array.from({ length: 40 }, (_, i) => `0.0${i % 10}s call     test_many.py::test_n[${i}]`)
    const text = [...many.slice(0, 10), ...extra, many[many.length - 1]].join('\n')
    expect(slowRows(pytestFilter.compress(text, '', 0, ['pytest', '--durations=40']))).toHaveLength(25)
  })
})
