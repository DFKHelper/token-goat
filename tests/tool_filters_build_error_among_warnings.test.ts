// One build error must stay visible among many warnings when a long build output is shortened (w462). Fixture provenance: the gcc lines follow the diagnostic format in "Diagnostic Message Formatting Options" of the GCC manual, https://gcc.gnu.org/onlinedocs/gcc/Diagnostic-Message-Formatting-Options.html (FORMAT-DERIVED: `file:line:col: severity: text`, then the source line and a caret line), and the javac lines follow the `File.java:line: severity: text` form of the javac documentation, https://docs.oracle.com/en/java/javase/21/docs/specs/man/javac.html (FORMAT-DERIVED). The make tail is the `make: *** [target] Error 1` form of the GNU make manual (FORMAT-DERIVED). The warnings-only expectation in the last block is a CAPTURE of this repository at commit a348e02 before the change.

import { describe, expect, it } from 'vitest'

import { javacFilter, makeFilter } from '../src/tool_filters/index.js'
import { truncateMiddleSmart } from '../src/tool_filters/helpers.js'

const CAP = { maxLines: 40 }

function gccWarning(dir: string, n: number, extra = ''): string[] {
  return [
    `src/${dir}/part${n}.c:${n}:5: warning: unused variable "slot${n}" [-Wunused-variable${extra}]`,
    `    ${n} |     int slot${n} = compute(${n});`,
    '      |         ^~~~~~',
  ]
}

const GCC_ERROR = [
  'src/core/frame.c:98:12: error: "struct frame" has no member named "width"',
  '   98 |     return f->width;',
  '      |             ^~',
]

function makeRun(extra = ''): string {
  const lines: string[] = []
  for (let n = 1; n <= 40; n++) lines.push(...gccWarning('net', n, extra))
  lines.push(...GCC_ERROR)
  for (let n = 41; n <= 80; n++) lines.push(...gccWarning('ui', n, extra))
  lines.push('make: *** [Makefile:22: build/frame.o] Error 1', 'make: *** Waiting for unfinished jobs....')
  return lines.join('\n')
}

describe('a compiler error among many warnings', () => {
  it('make keeps the one gcc error among 80 warnings in 245 lines', () => {
    const text = makeRun()
    expect(text.split('\n')).toHaveLength(245)
    const result = makeFilter.apply(text, '', 2, ['make'], CAP)
    expect(result.text).toContain('has no member named "width"')
    expect(result.text.split('\n').length).toBeLessThanOrEqual(CAP.maxLines)
  })

  it('javac keeps the one error among 80 lint warnings', () => {
    const lines: string[] = []
    const warning = (n: number): string[] => [
      `src/Net${n}.java:${n}: warning: [unchecked] unchecked call to add(E) as a member of the raw type List`,
      `        list${n}.add(item${n});`,
      '                ^',
    ]
    for (let n = 1; n <= 40; n++) lines.push(...warning(n))
    lines.push('src/Core.java:98: error: cannot find symbol', '        return f.width;', '                ^')
    for (let n = 41; n <= 80; n++) lines.push(...warning(n))
    lines.push('1 error', '80 warnings')
    const result = javacFilter.apply(lines.join('\n'), '', 1, ['javac', '-Xlint:all', 'Core.java'], CAP)
    expect(result.text).toContain('cannot find symbol')
    expect(result.text.split('\n').length).toBeLessThanOrEqual(CAP.maxLines)
  })

  it('a warning that names -Werror is still a warning, so the real error keeps its slot', () => {
    const result = makeFilter.apply(makeRun(', -Werror=unused-variable'), '', 2, ['make'], CAP)
    expect(result.text).toContain('has no member named "width"')
  })

  it('a warning in a file called error.c is still a warning, so the real error keeps its slot', () => {
    const lines: string[] = []
    for (let n = 1; n <= 40; n++) lines.push(`src/error.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]`)
    lines.push(GCC_ERROR[0]!)
    for (let n = 41; n <= 80; n++) lines.push(`src/error.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]`)
    const out = truncateMiddleSmart(lines, 30)
    expect(out).toContain(GCC_ERROR[0])
    expect(out.length).toBeLessThanOrEqual(30)
  })

  it('an error line whose text mentions a warning is still an error', () => {
    const lines: string[] = []
    for (let n = 1; n <= 40; n++) lines.push(`src/a.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]`)
    lines.push('src/b.c:7:1: error: unknown warning: "-Wfoo"')
    for (let n = 41; n <= 80; n++) lines.push(`src/a.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]`)
    expect(truncateMiddleSmart(lines, 30)).toContain('src/b.c:7:1: error: unknown warning: "-Wfoo"')
  })

  it('many errors still keep the first ones and the last ones', () => {
    const lines: string[] = []
    for (let n = 1; n <= 100; n++) lines.push(`src/e.c:${n}:1: error: problem ${n}`, `filler ${n}`, `filler more ${n}`)
    const out = truncateMiddleSmart(lines, 40).join('\n')
    expect(out).toContain('problem 100')
    expect(out).toContain('problem 1\n')
  })

  it('an output within the budget is returned unchanged', () => {
    const lines = [...GCC_ERROR, ...gccWarning('net', 1)]
    expect(truncateMiddleSmart(lines, 40)).toEqual(lines)
  })
})

describe('warnings alone keep the lines they kept before', () => {
  it('100 warning lines at a 30-line budget', () => {
    const lines: string[] = []
    for (let n = 1; n <= 100; n++) lines.push(n % 3 === 0 ? `src/a.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]` : `    ${n} | text`)
    const out = truncateMiddleSmart(lines, 30)
    expect(out).toEqual(EXPECTED_WARNINGS_ONLY)
  })
})

const w = (n: number): string => `src/a.c:${n}:5: warning: unused variable "v${n}" [-Wunused-variable]`
const t = (n: number): string => `    ${n} | text`
const EXPECTED_WARNINGS_ONLY: string[] = [
  t(1), t(2), w(3), t(4), t(5), w(6), t(7), t(8), w(9), t(10), t(11), w(12), t(13), t(14), w(15), t(16),
  '--- 71 lines omitted ---',
  t(88), t(89), w(90), t(91), t(92), w(93), t(94), t(95), w(96), t(97), t(98), w(99), t(100),
]
