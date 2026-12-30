// A failed pip install must still name the package that failed (w462). Fixture provenance: HAND-DERIVED from the line shapes `Collecting NAME`, `  Downloading ...`, `  Installing build dependencies: ...` and `error: subprocess-exited-with-error` that pip prints, with the failing package placed last; the source of those shapes is the brief's report on pip 25 (report_404_Q13), not a captured run, so nothing here proves what a shipped pip prints.

import { describe, expect, it } from 'vitest'

import { PACKAGE_MANAGER_FILTERS, TOOL_FILTERS } from '../src/tool_filters/index.js'

const pipFilter = [...TOOL_FILTERS, ...PACKAGE_MANAGER_FILTERS].find((f) => f.name === 'pip')!

const names = Array.from({ length: 9 }, (_, i) => `pkg${i + 1}`)

function collecting(list: string[]): string[] {
  return list.flatMap((n) => [`Collecting ${n}`, `  Downloading ${n}-1.0.tar.gz (12 kB)`])
}

const FAILURE = [
  '  Installing build dependencies: started',
  "  Installing build dependencies: finished with status 'error'",
  '  error: subprocess-exited-with-error',
]

describe('pip install that failed', () => {
  const argv = ['pip', 'install', ...names]

  it('names the ninth package when it is the one that failed', () => {
    const text = [...collecting(names), ...FAILURE].join('\n')
    const result = pipFilter.apply(text, '', 1, argv)
    expect(result.text).toContain('Collecting pkg9')
    expect(result.text).toContain('error: subprocess-exited-with-error')
  })

  it('names it once, and keeps it before the error line', () => {
    const text = [...collecting(names), ...FAILURE].join('\n')
    const out = pipFilter.apply(text, '', 1, argv).text
    expect(out.split('Collecting pkg9')).toHaveLength(2)
    expect(out.indexOf('Collecting pkg9')).toBeLessThan(out.indexOf('error: subprocess-exited-with-error'))
    expect(out).toMatch(/\+3 more.*Collecting/i)
  })

  it('does not repeat a package already among the first five', () => {
    const text = [...collecting(names.slice(0, 3)), ...FAILURE].join('\n')
    expect(pipFilter.apply(text, '', 1, ['pip', 'install', 'pkg1']).text.split('Collecting pkg3')).toHaveLength(2)
  })

  it('a passing run comes out as before', () => {
    const text = [...collecting(names), 'Successfully installed pkg1 pkg2 pkg3 pkg4 pkg5 pkg6 pkg7 pkg8 pkg9'].join('\n')
    const out = pipFilter.apply(text, '', 0, argv).text
    expect(out).not.toContain('Collecting pkg9')
    expect(out).not.toContain('Collecting pkg6')
    expect(out).toMatch(/\+4 more.*Collecting/i)
  })
})
