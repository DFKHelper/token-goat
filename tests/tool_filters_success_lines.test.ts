/** Lines that only report success fold into a count; the verdict, a failing test's name and its error stay. Provenance of each fixture is in tests/fixtures/success_line_formats.ts. */
import { describe, expect, it } from 'vitest'

import { bunFilter, denoFilter, filterByName } from '../src/tool_filters/index.js'
import {
  bunTestRun, CAPTURE_PIP_ALL_SATISFIED, CAPTURE_PIP_SATISFIED_THEN_ERROR, denoTestRun,
} from './fixtures/success_line_formats.js'

const pipFilter = filterByName('pip')!

type Run = (text: string, code: number) => string
const bunRuns: Array<[string, Run]> = [
  ['compress', (t, c) => bunFilter.compress(t, '', c, ['bun', 'test'])],
  ['apply', (t, c) => bunFilter.apply(t, '', c, ['bun', 'test']).text],
]
const denoRuns: Array<[string, Run]> = [
  ['compress', (t, c) => denoFilter.compress(t, '', c, ['deno', 'test'])],
  ['apply', (t, c) => denoFilter.apply(t, '', c, ['deno', 'test']).text],
]
const pipRuns: Array<[string, Run]> = [
  ['compress', (t, c) => pipFilter.compress(t, '', c, ['pip', 'install', 'x'])],
  ['apply', (t, c) => pipFilter.apply(t, '', c, ['pip', 'install', 'x']).text],
]

describe('bun test folds uncoloured pass lines', () => {
  for (const [label, run] of bunRuns) {
    it(`folds 39 passes, keeps the verdict (${label})`, () => {
      const out = run(bunTestRun(40, null), 0)
      expect(out).not.toContain('(pass) case 7')
      expect(out).toContain('collapsed 40 passing tests')
      expect(out).toContain(' 40 pass')
      expect(out).toContain('Ran 40 tests across 1 file.')
    })
    it(`keeps the failing test, its error and the verdict from the middle (${label})`, () => {
      const out = run(bunTestRun(40, 20), 1)
      expect(out).not.toContain('(pass) case 7')
      expect(out).toContain('collapsed 39 passing tests')
      expect(out).toContain('(fail) case 20')
      expect(out).toContain('error: expect(received).toBe(expected)')
      expect(out).toContain('Received: 4')
      expect(out).toContain(' 39 pass')
      expect(out).toContain(' 1 fail')
    })
  }
})

describe('deno test folds passing test lines but never the verdict', () => {
  for (const [label, run] of denoRuns) {
    it(`folds the ok lines, keeps the verdict line (${label})`, () => {
      const out = run(denoTestRun(40, null), 0)
      expect(out).not.toContain('case 7 ... ok')
      expect(out).toContain('collapsed 40 passing tests')
      expect(out).toContain('ok | 40 passed | 0 failed (45ms)')
    })
    it(`keeps the failing test, its error and the verdict (${label})`, () => {
      const out = run(denoTestRun(40, 20), 1)
      expect(out).not.toContain('case 7 ... ok')
      expect(out).toContain('case 20 ... FAILED (2ms)')
      expect(out).toContain('error: AssertionError: Values are not equal.')
      expect(out).toContain('FAILED | 39 passed | 1 failed (45ms)')
    })
    it(`keeps a test whose name holds the pass mark (${label})`, () => {
      const lines = denoTestRun(40, null).split('\n')
      lines.splice(5, 0, 'handles ... ok | 3 passed | 0 failed ... FAILED (2ms)')
      const out = run(lines.join('\n'), 1)
      expect(out).toContain('handles ... ok | 3 passed | 0 failed ... FAILED (2ms)')
    })
  }
})

describe('pip folds each requirement that is already installed', () => {
  for (const [label, run] of pipRuns) {
    it(`counts them like tox does, nothing else is lost (${label})`, () => {
      const out = run(CAPTURE_PIP_ALL_SATISFIED, 0)
      expect(out).not.toContain('Requirement already satisfied: anyio')
      expect(out).toContain("collapsed 6 'Requirement already satisfied' lines")
    })
    it(`keeps the error lines of a failed run (${label})`, () => {
      const out = run(CAPTURE_PIP_SATISFIED_THEN_ERROR, 1)
      expect(out).not.toContain('Requirement already satisfied: cffi')
      expect(out).toContain("collapsed 4 'Requirement already satisfied' lines")
      expect(out).toContain('ERROR: Could not find a version that satisfies the requirement nonexistent-pkg-w366')
      expect(out).toContain('ERROR: No matching distribution found for nonexistent-pkg-w366')
    })
  }
})
