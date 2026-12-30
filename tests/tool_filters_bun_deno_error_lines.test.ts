// A long bun or deno script run is cut to a line budget; the failing test and its error in the middle must survive the cut. The bun fixture is a CAPTURE row (tests/fixtures/bun_test_real_captures.ts); the deno rows are FORMAT-DERIVED, see the comment on them.

import { describe, expect, it } from 'vitest'

import { selectFilterMatch } from '../src/tool_filters/dispatch.js'
import { bunFilter, denoFilter, selectFilter } from '../src/tool_filters/index.js'
import { stripPrefixes } from '../src/tool_filters/helpers.js'
import { CAPTURE_BUN_TEST_FAIL_IN_MIDDLE } from './fixtures/bun_test_real_captures.js'

const numbered = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`)

describe('bun script run keeps the error lines of a long output', () => {
  for (const [label, run] of [
    ['compress', (t: string) => bunFilter.compress(t, '', 1, ['bun', 'run', 'test'])],
    ['apply', (t: string) => bunFilter.apply(t, '', 1, ['bun', 'run', 'test']).text],
  ] as const) {
    it(`keeps the failing test name and its error from the middle of 140 lines (${label})`, () => {
      const out = run(CAPTURE_BUN_TEST_FAIL_IN_MIDDLE)
      expect(out).toContain('(fail) case 60')
      expect(out).toContain('error: expect(received).toBe(expected)')
      expect(out).toContain('Expected: 5')
      expect(out).toContain('Received: 4')
      expect(out).toContain('Ran 120 tests across 1 file.')
      expect(out).toContain('ran case 1')
    })
  }

  it('cuts a long clean run to the same budget as before', () => {
    const out = bunFilter.compress(numbered('ran case', 300).join('\n'), '', 0, ['bun', 'run', 'dev'])
    const lines = out.split('\n')
    expect(lines.length).toBeLessThanOrEqual(81)
    expect(lines[0]).toBe('ran case 1')
    expect(lines[59]).toBe('ran case 60')
    expect(lines[60]).toBe(`${'.'.repeat(3)} [220 more lines elided by token-goat]`)
    expect(lines[lines.length - 1]).toBe('ran case 300')
    expect(out).toMatch(/\[\d+ more lines elided by token-goat\]/)
    expect(out).not.toContain('ran case 150')
  })

  it('does not cut a run of 80 non-blank lines', () => {
    const text = numbered('ran case', 80).join('\n')
    expect(bunFilter.compress(text, '', 0, ['bun', 'run', 'dev'])).toBe(text)
  })
})

// FORMAT-DERIVED: the uncaught-error shape `error: Uncaught (in promise) ReferenceError: ...` with the source line, a caret line and an `at` frame is read off denoland/deno tests/specs/run/window/window3.out (https://github.com/denoland/deno/blob/main/tests/specs/run/window/window3.out); the surrounding `tick N` lines and the file path are hand-written.
const DENO_ERROR_BLOCK = [
  'error: Uncaught (in promise) Error: boom',
  '    throw new Error("boom");',
  '          ^',
  '    at file:///proj/main.ts:3:9',
]

function denoRun(total: number, at: number): string {
  const lines = numbered('tick', total)
  lines.splice(at, 0, ...DENO_ERROR_BLOCK)
  return lines.join('\n')
}

describe('deno script run keeps the error lines of a long output', () => {
  for (const [label, run] of [
    ['compress', (t: string, argv: string[]) => denoFilter.compress(t, '', 1, argv)],
    ['apply', (t: string, argv: string[]) => denoFilter.apply(t, '', 1, argv).text],
  ] as const) {
    it(`keeps an error in the middle of 200 lines (${label})`, () => {
      const out = run(denoRun(200, 100), ['deno', 'run', 'main.ts'])
      expect(out).toContain('error: Uncaught (in promise) Error: boom')
      expect(out).toContain('    at file:///proj/main.ts:3:9')
      expect(out).toContain('tick 1')
      expect(out).toContain('tick 200')
    })
  }

  it('keeps it for a task run too', () => {
    const out = denoFilter.compress(denoRun(200, 100), '', 1, ['deno', 'task', 'dev'])
    expect(out).toContain('error: Uncaught (in promise) Error: boom')
  })

  it('cuts a long clean run to the same budget as before', () => {
    const out = denoFilter.compress(numbered('tick', 300).join('\n'), '', 0, ['deno', 'run', 'main.ts'])
    const lines = out.split('\n')
    expect(lines.length).toBeLessThanOrEqual(61)
    expect(lines[0]).toBe('tick 1')
    expect(lines[39]).toBe('tick 40')
    expect(lines[40]).toBe(`${'.'.repeat(3)} [240 more lines elided by token-goat]`)
    expect(lines[lines.length - 1]).toBe('tick 300')
    expect(out).toMatch(/\[\d+ more lines elided by token-goat\]/)
    expect(out).not.toContain('tick 150')
  })
})

describe('bunx is a package runner like npx', () => {
  it('resolves the tool it starts', () => {
    expect(stripPrefixes(['bunx', 'vitest', 'run'])).toEqual(['vitest', 'run'])
    expect(stripPrefixes(['bunx', '--bun', 'vitest', 'run'])).toEqual(['vitest', 'run'])
    expect(stripPrefixes(['bunx'])).toEqual(['bunx'])
  })

  it('routes a tool started through bunx to its own filter, as through npx', () => {
    expect(selectFilter(['bunx', 'vitest', 'run'])?.name).toBe(selectFilter(['npx', 'vitest', 'run'])?.name)
    expect(selectFilter(['bunx', 'vitest', 'run'])?.name).not.toBe('bun')
    expect(selectFilterMatch(['bunx', 'eslint', '.'])?.argv).toEqual(['eslint', '.'])
  })

  it('leaves bun commands that are not the package runner on the bun filter', () => {
    expect(selectFilter(['bun', 'run', 'dev'])?.name).toBe('bun')
    expect(selectFilter(['bun', 'install'])?.name).toBe('bun')
  })

  it('does not lose the error of a tool no filter knows, started through bunx', () => {
    const text = denoRun(300, 150)
    const match = selectFilterMatch(['bunx', 'some-unlisted-tool', '--flag'])
    const out = match === null ? text : match.filter.apply(text, '', 1, match.argv).text
    expect(out).toContain('error: Uncaught (in promise) Error: boom')
    expect(out).toContain('    at file:///proj/main.ts:3:9')
  })
})
