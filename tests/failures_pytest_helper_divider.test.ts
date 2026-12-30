import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { extractFailures, getFailureCount } from '../src/failures.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CAPTURE = fs.readFileSync(path.join(HERE, 'fixtures', 'tool_output', 'pytest-9.0.3-run-failing.txt'), 'utf-8')

// Provenance for the inline rows: FORMAT-DERIVED from pytest src/_pytest/_code/code.py line 1419 (`entrysep: ClassVar = "_ "`, the traceback divider) and src/_pytest/terminal.py lines 1269 and 1286 (`write_sep("_", msg)`, the per-test header), read from the main branch on 2026-12-29. The fixture file is a CAPTURE row in tests/fixtures/PROVENANCE.tsv.
describe('pytest traceback divider is not a test header', () => {
  it('counts the captured run as the 3 failures its own last line states', () => {
    expect(CAPTURE).toContain('3 failed, 41 passed')
    const result = extractFailures(CAPTURE)
    expect(result.runner).toBe('pytest')
    expect(getFailureCount(result)).toBe(3)
    expect(result.blocks.map((b) => b.name)).toEqual(['test_div_by_zero_is_inf', 'test_add_strings', 'test_load_missing'])
  })

  it('keeps the helper error inside the block of the test that raised it', () => {
    const block = extractFailures(CAPTURE).blocks[0]!
    expect(block.body).toContain('ZeroDivisionError: division by zero')
    expect(block.body).toContain('calc.py:6')
  })

  const divider = '_ '.repeat(40).trimEnd()
  const failures = (names: string[]): string =>
    [
      '=== FAILURES ===',
      ...names.flatMap((n) => [`___ ${n} ___`, 'def helper():', `E   ${n} raised`, divider, 'helper body', `E   inner ${n}`, '']),
      '=== short test summary info ===',
      ...names.map((n) => `FAILED t.py::${n} - boom`),
      `=== ${names.length} failed in 0.1s ===`,
    ].join('\n')

  it('counts two helper failures as two', () => {
    const result = extractFailures(failures(['test_a', 'test_b']))
    expect(result.blocks.map((b) => b.name)).toEqual(['test_a', 'test_b'])
    expect(result.blocks[1]!.body).toContain('inner test_b')
  })

  it('keeps a parametrised name, spaces and underscores included', () => {
    const result = extractFailures(failures(['test_x[a b_c]']))
    expect(result.blocks.map((b) => b.name)).toEqual(['test_x[a b_c]'])
  })

  it('keeps a captured-stdout section inside its block', () => {
    const text = ['=== FAILURES ===', '___ test_p ___', 'E  boom', '----- Captured stdout call -----', 'printed line', '=== 1 failed in 0.1s ==='].join('\n')
    const result = extractFailures(text)
    expect(result.blocks).toHaveLength(1)
    expect(result.blocks[0]!.body).toContain('printed line')
  })

  it('reads a hostile line of underscores and spaces as body text', () => {
    const hostile = '_ '.repeat(100_000) + '_'.repeat(100_000)
    const text = ['=== FAILURES ===', '___ test_h ___', hostile, 'E  kept', '=== 1 failed in 0.1s ==='].join('\n')
    const result = extractFailures(text)
    expect(result.blocks.map((b) => b.name)).toEqual(['test_h'])
    expect(result.blocks[0]!.body).toContain('E  kept')
  })
})
