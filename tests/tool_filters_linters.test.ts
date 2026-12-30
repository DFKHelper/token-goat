// Batch C golden tests — linter filters. Faithfully ported from the Python suite (test_bash_compress.py linter classes). These are the regression spec for the 16 filters in src/tool_filters/linters.ts, linters_js.ts and linters_python.ts.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { LINTER_FILTERS, TOOL_FILTERS, detectFromCommand, selectFilter } from '../src/tool_filters/index.js'
import { compressOutput } from '../src/tool_filters/dispatch.js'
import { CAPTURE_ESLINT_40_FILES } from './fixtures/eslint_real_captures.js'
import { CAPTURE_MYPY_PLAIN, CAPTURE_MYPY_PRETTY } from './fixtures/mypy_real_captures.js'
import { CAPTURE_PYRIGHT_MULTILINE } from './fixtures/pyright_real_captures.js'

// --------------------------------------------------------------------------- Helpers ---------------------------------------------------------------------------

const filterByName = (name: string) => {
  const f = TOOL_FILTERS.find((x) => x.name === name) ?? LINTER_FILTERS.find((x) => x.name === name)
  if (!f) throw new Error(`Filter not found: ${name}`)
  return f
}

const tscFilter = filterByName('tsc')
const ruffFilter = filterByName('ruff')
const mypyFilter = filterByName('mypy')
const pylintFilter = filterByName('pylint')
const oxlintFilter = filterByName('oxlint')
const eslintFilter = filterByName('eslint')
const biomeFilter = filterByName('biome')
const linterFilter = filterByName('linter')
const golangciFilter = filterByName('golangci-lint')
const phpstanFilter = filterByName('phpstan')
const swiftlintFilter = filterByName('swiftlint')
const blackIsortFilter = filterByName('black-isort')
const prettierFilter = filterByName('prettier')
const ktlintFilter = filterByName('ktlint')
const cppcheckFilter = filterByName('cppcheck')
const clangTidyFilter = filterByName('clang-tidy')

// --------------------------------------------------------------------------- LINTER_FILTERS array ---------------------------------------------------------------------------

describe('LINTER_FILTERS', () => {
  it('exports 16 filter entries', () => {
    expect(LINTER_FILTERS).toHaveLength(16)
  })

  it('all filters are registered in TOOL_FILTERS after PACKAGE_MANAGER_FILTERS', () => {
    for (const f of LINTER_FILTERS) {
      expect(TOOL_FILTERS).toContain(f)
    }
  })

  it('PylintFilter precedes generic LinterFilter in LINTER_FILTERS (dispatch precedence)', () => {
    const pylintIdx = LINTER_FILTERS.findIndex((f) => f.name === 'pylint')
    const linterIdx = LINTER_FILTERS.findIndex((f) => f.name === 'linter')
    expect(pylintIdx).toBeGreaterThanOrEqual(0)
    expect(linterIdx).toBeGreaterThan(pylintIdx)
  })

  it('tsc is first in LINTER_FILTERS (matches Python order)', () => {
    expect(LINTER_FILTERS[0]?.name).toBe('tsc')
  })

  it('clang-tidy is last in LINTER_FILTERS (matches Python order)', () => {
    expect(LINTER_FILTERS[LINTER_FILTERS.length - 1]?.name).toBe('clang-tidy')
  })
})

// --------------------------------------------------------------------------- TscFilter ---------------------------------------------------------------------------

describe('TscFilter', () => {
  it('matches bare tsc', () => {
    expect(tscFilter.matches(['tsc'])).toBe(true)
  })

  it('matches npx tsc', () => {
    expect(tscFilter.matches(['npx', 'tsc', '--noEmit'])).toBe(true)
  })

  it('matches yarn tsc', () => {
    expect(tscFilter.matches(['yarn', 'tsc'])).toBe(true)
  })

  it('matches pnpm exec tsc', () => {
    expect(tscFilter.matches(['pnpm', 'exec', 'tsc'])).toBe(true)
  })

  it('does not match npx eslint', () => {
    expect(tscFilter.matches(['npx', 'eslint', 'src/'])).toBe(false)
  })

  it('deduplicates same TS code across many occurrences, keeping first 3', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `src/file${i}.ts(10,5): error TS2345: Type 'string' is not assignable to type 'number'.`,
    )
    const result = tscFilter.apply(lines.join('\n'), '', 1, ['tsc'])
    expect(result.text).toContain('src/file0.ts')
    expect(result.text).toContain('src/file2.ts')
    expect(result.text).not.toContain('src/file3.ts(10,5)')
    expect(result.text).toMatch(/dropped \d+ more TS2345/)
  })

  it('collapses watch cycles, keeping first and last', () => {
    const init = '[1:00:00 AM] Starting compilation in watch mode...'
    const cycle = '[1:00:05 AM] Starting incremental compilation...'
    const err = 'src/foo.ts(1,1): error TS2345: bad type.'
    const input = [init, err, cycle, err, cycle, err].join('\n')
    const result = tscFilter.apply(input, '', 0, ['tsc', '--watch'])
    expect(result.text).toContain(init)
    expect(result.text).toMatch(/dropped \d+ intermediate watch cycle/)
  })

  it('counts up-to-date project lines in build mode', () => {
    const lines = [
      "[1:00:00 AM] Projects in this build:",
      "    * tsconfig.json",
      "[1:00:01 AM] Project 'tsconfig.json' is up to date because its output is newer than its input.",
      "[1:00:01 AM] Project 'tsconfig.lib.json' is up to date because its output is newer than its input.",
      "[1:00:01 AM] Found 0 errors.",
    ].join('\n')
    const result = tscFilter.apply(lines, '', 0, ['tsc', '--build'])
    expect(result.text).not.toContain('Projects in this build')
    expect(result.text).toMatch(/up-to-date project/)
    expect(result.text).toContain('Found 0 errors')
  })
})

// --------------------------------------------------------------------------- RuffFilter ---------------------------------------------------------------------------

describe('RuffFilter', () => {
  it('matches ruff', () => {
    expect(ruffFilter.matches(['ruff', 'check', '.'])).toBe(true)
  })

  it('summarises repeated rule codes across multiple files', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `src/file${Math.floor(i / 2)}.py:${i + 1}:1: E501 Line too long (120 > 88 characters)`,
    )
    lines.push('Found 6 errors.')
    const result = ruffFilter.apply(lines.join('\n'), '', 1, ['ruff', 'check', '.'])
    // 3 unique files each with 2 occurrences: qualifies for summary (≥3 occ, ≥2 files)
    expect(result.text).toMatch(/E501.*occurrences in \d+ files/)
    expect(result.text).toContain('Found 6 errors.')
  })

  it('strips success banner on exit 0, returns empty', () => {
    const result = ruffFilter.apply('All checks passed!\n', '', 0, ['ruff', 'check', '.'])
    expect(result.text.trim()).toBe('')
  })

  it('format: counts reformatted lines and keeps summary', () => {
    const lines = [
      'reformatted src/a.py',
      'reformatted src/b.py',
      'reformatted src/c.py',
      '3 files reformatted, 0 files left unchanged',
    ].join('\n')
    const result = ruffFilter.apply(lines, '', 0, ['ruff', 'format', '.'])
    expect(result.text).toContain('3 files reformatted')
    expect(result.text).toMatch(/collapsed.*reformatted/i)
    expect(result.text).not.toContain('reformatted src/a.py')
  })

  it('parses the real default "full" format and compresses repeated violations while keeping representative detail', () => {
    const lines = [
      'file1.py:12:5: F401 [*] `os` imported but unused',
      '   |',
      '12 | import os',
      '   |     ^^',
      '   = help: Remove unused import: `os`',
      '',
      'file1.py:20:5: F401 [*] `sys` imported but unused',
      '   |',
      '20 | import sys',
      '   |     ^^^',
      '   = help: Remove unused import: `sys`',
      '',
      'file2.py:5:5: F401 [*] `json` imported but unused',
      '   |',
      '5 | import json',
      '   |     ^^^^',
      '   = help: Remove unused import: `json`',
      '',
      'file2.py:9:5: F401 [*] `re` imported but unused',
      '   |',
      '9 | import re',
      '   |     ^^',
      '   = help: Remove unused import: `re`',
      '',
      'file3.py:20:1: E501 Line too long (92 > 88)',
      '   |',
      '20 | some_very_long_line_of_code_that_exceeds_the_limit_by_a_meaningful_margin_here',
      '   |',
      '   = help: Consider breaking this line up',
      '',
      'Found 5 errors.',
    ].join('\n')
    const result = ruffFilter.apply(lines, '', 1, ['ruff', 'check', '.'])

    // Collapsed code: one summary line with the real count, context dropped for every occurrence — not just the header, and not left as noise.
    expect(result.text).toMatch(/F401: 4 occurrences in 2 files/)
    expect(result.text).not.toContain('import sys')
    expect(result.text).not.toContain('import json')
    expect(result.text).not.toContain('import re')
    expect(result.text).not.toContain('12 | import os')

    // Under-threshold violation keeps its full context/help block intact
    expect(result.text).toContain('E501 Line too long')
    expect(result.text).toContain(
      'some_very_long_line_of_code_that_exceeds_the_limit_by_a_meaningful_margin_here',
    )
    expect(result.text).toContain('help: ')

    expect(result.text).toContain('Found 5 errors.')
  })

  it('collapses the modern full format, where the code leads and the location is on an arrow line', () => {
    // Literal capture from ruff 0.14.14 running "ruff check --select F401" over three files that each import os, sys and json without using them. Since ruff 0.9 the full format no longer starts a violation with "file:line:col:".
    const record = (code: string, name: string, file: string, line: number): string[] => [
      `${code} [*] \`${name}\` imported but unused`,
      ` --> ${file}:${line}:8`,
      '  |',
      '1 | import os',
      '2 | import sys',
      '3 | import json',
      '  |',
      `help: Remove unused import: \`${name}\``,
      '',
    ]
    const lines = [
      ...['a.py', 'b.py', 'c.py'].flatMap((f) => [
        ...record('F401', 'os', f, 1),
        ...record('F401', 'sys', f, 2),
        ...record('F401', 'json', f, 3),
      ]),
      'Found 9 errors.',
      '[*] 9 fixable with the `--fix` option.',
    ].join('\n')
    const result = ruffFilter.apply(lines, '', 1, ['ruff', 'check', '.'])

    expect(result.text.trim().split('\n').filter((l) => l.trim() !== '')).toEqual([
      'F401: 9 occurrences in 3 files (example: F401 [*] `os` imported but unused); places: a.py:1, a.py:2, a.py:3, b.py:1, b.py:2, b.py:3, c.py:1, c.py:2, c.py:3',
      '[*] 9 fixable with the `--fix` option.',
      'Found 9 errors.',
    ])
    expect(result.text).not.toContain('import sys')
    expect(result.text).not.toContain('-->')
    expect(result.text).not.toContain('help:')
  })

  it('collapses repeated context blocks when every occurrence is in one file', () => {
    // "ruff check one_file.py" is a common invocation, and the summary rule needs two files, so it used to return its input byte for byte no matter how long the report. Summarising would be wrong here: a one-file report is read for its line numbers. So the locations all stay and only the repeated caret/context/help blocks go.
    const record = (name: string, line: number): string[] => [
      `F401 [*] \`${name}\` imported but unused`,
      ` --> only.py:${line}:8`,
      '  |',
      '1 | import os',
      '2 | import sys',
      '3 | import json',
      '  |',
      `help: Remove unused import: \`${name}\``,
      '',
    ]
    const lines = [
      ...record('os', 1),
      ...record('sys', 2),
      ...record('json', 3),
      'Found 3 errors.',
    ].join('\n')
    const result = ruffFilter.apply(lines, '', 1, ['ruff', 'check', 'only.py'])

    expect(result.text.trim().split('\n').filter((l) => l.trim() !== '')).toEqual([
      'F401 [*] `os` imported but unused',
      ' --> only.py:1:8',
      '  |',
      '1 | import os',
      '2 | import sys',
      '3 | import json',
      '  |',
      'help: Remove unused import: `os`',
      'F401 [*] `sys` imported but unused',
      ' --> only.py:2:8',
      'F401 [*] `json` imported but unused',
      ' --> only.py:3:8',
      'Found 3 errors.',
      '[token-goat: dropped 2 repeated source-context blocks (locations kept)]',
    ])
    expect(result.text.length).toBeLessThan(lines.length)
  })

  it('leaves a single-file report alone when the code repeats fewer than three times', () => {
    const lines = [
      'F401 [*] `os` imported but unused',
      ' --> only.py:1:8',
      '  |',
      '1 | import os',
      '  |',
      'help: Remove unused import: `os`',
      '',
      'F401 [*] `sys` imported but unused',
      ' --> only.py:2:8',
      '  |',
      '2 | import sys',
      '  |',
      'help: Remove unused import: `sys`',
      '',
      'Found 2 errors.',
    ].join('\n')
    const result = ruffFilter.apply(lines, '', 1, ['ruff', 'check', 'only.py'])
    expect(result.text.trim()).toBe(lines.trim())
  })
})

// --------------------------------------------------------------------------- ESLintFilter ---------------------------------------------------------------------------

describe('ESLintFilter', () => {
  it('matches eslint', () => {
    expect(eslintFilter.matches(['eslint', 'src/'])).toBe(true)
  })

  it('fast path: returns summary line when exit code is 0 and output contains one', () => {
    const stdout = '✖ 0 problems (0 errors, 0 warnings)'
    const result = eslintFilter.apply(stdout, '', 0, ['eslint', 'src/'])
    expect(result.text).toContain('0 problems')
  })

  // PROVENANCE CAPTURE: the first lines of `npx eslint --print-config src/a.ts` (eslint v10.15.0, exit 0) run in this repository on 2026-12-26.
  it('keeps what eslint printed on exit 0 with no summary, such as --print-config', () => {
    const config = '{\n  "linterOptions": {\n    "reportUnusedDisableDirectives": 1\n  },\n  "rules": {\n    "constructor-super": [\n      0\n    ],\n    "for-direction": [\n      2\n    ]\n  }\n}\n'
    const result = eslintFilter.apply(config, '', 0, ['npx', 'eslint', '--print-config', 'src/a.ts'])
    expect(result.text).not.toMatch(/no errors/i)
    for (const needle of ['"linterOptions"', '"reportUnusedDisableDirectives": 1', '"constructor-super"', '"for-direction"']) expect(result.text).toContain(needle)
  })

  // Regression: ESLint exits 0 whenever there are no *errors*, even when warnings were emitted (unless --max-warnings is set). The clean-exit fast path used to blindly search for a "✖ N problems" summary line and fall back to a blanket "ESLint: no errors" otherwise -- silently discarding real warning lines whenever the output has no stylish-style summary footer (e.g. --format unix, or a summary line the caller stripped).
  it('surfaces warning lines instead of a false "no errors" when exit code is 0 but warnings were emitted (no summary footer)', () => {
    const header = '/project/src/foo.ts'
    const warning = "  12:8  warning  'x' is defined but never used  no-unused-vars"
    const input = [header, warning].join('\n')
    const result = eslintFilter.apply(input, '', 0, ['eslint', 'src/'])
    expect(result.text).not.toMatch(/no errors/i)
    expect(result.text).toContain(header)
    expect(result.text).toContain(warning)
  })

  it('surfaces warning lines instead of a false "no errors" when exit code is 0 with a stylish summary footer showing only warnings', () => {
    const header = '/project/src/foo.ts'
    const warning = "  12:8  warning  'x' is defined but never used  no-unused-vars"
    const summary = '✖ 1 problem (0 errors, 1 warning)'
    const input = [header, warning, '', summary].join('\n')
    const result = eslintFilter.apply(input, '', 0, ['eslint', 'src/'])
    expect(result.text).toContain(warning)
    expect(result.text).toContain(summary)
  })

  it('deduplicates warnings by rule, keeping first 3, noting more', () => {
    const header = '/project/src/foo.ts'
    const issues = Array.from(
      { length: 5 },
      (_, i) => `  ${10 + i}:1  warning  no-console call  no-console`,
    )
    const summary = '✖ 5 problems (0 errors, 5 warnings)'
    const input = [header, ...issues, summary].join('\n')
    const result = eslintFilter.apply(input, '', 1, ['eslint', 'src/'])
    expect(result.text).toContain(header)
    // First 3 kept
    expect(result.text).toContain(issues[0])
    expect(result.text).toContain(issues[2])
    // 4th onward deduplicated
    expect(result.text).not.toContain(issues[3])
    expect(result.text).toMatch(/\+2 more no-console warnings/)
    expect(result.text).toContain(summary)
  })

  it('keeps a path line with no issue lines under it, since it is not a lint stanza', () => {
    const input = '/project/src/clean.ts\n'
    const result = eslintFilter.apply(input, '', 1, ['eslint', 'src/'])
    // The line may be a crash message or a type error that only looks like a stanza header, so it is kept as printed
    expect(result.text).toContain('/project/src/clean.ts')
  })

  it('parses --format compact violations across multiple files instead of dropping them all (regression: every violation line also looks like a file header)', () => {
    const input = [
      "/project/src/foo.ts: line 10, col 5, Error - 'foo' is not defined. (no-undef)",
      "/project/src/foo.ts: line 12, col 3, Warning - 'bar' is defined but never used. (no-unused-vars)",
      '/project/src/bar.ts: line 4, col 1, Error - Parsing error: Unexpected token (no-rule)',
      '',
      '3 problems',
    ].join('\n')
    const result = eslintFilter.apply(input, '', 1, ['eslint', '--format', 'compact', 'src/'])
    expect(result.text).toContain('foo.ts')
    expect(result.text).toContain("'foo' is not defined")
    expect(result.text).toContain("'bar' is defined but never used")
    expect(result.text).toContain('bar.ts')
    expect(result.text).toContain('Parsing error: Unexpected token')
  })

  it('parses --format unix violations instead of dropping them all (regression: every violation line also looks like a file header)', () => {
    const input = [
      "/project/src/foo.ts:10:5: 'foo' is not defined [Error/no-undef]",
      "/project/src/foo.ts:12:3: 'bar' is defined but never used [Warning/no-unused-vars]",
      '',
      '2 problems',
    ].join('\n')
    const result = eslintFilter.apply(input, '', 1, ['eslint', '--format', 'unix', 'src/'])
    expect(result.text).toContain('foo.ts')
    expect(result.text).toContain("'foo' is not defined")
    expect(result.text).toContain("'bar' is defined but never used")
  })
})

describe('ESLintFilter under the shipping line cap', () => {
  // Preconditions on the fixture itself, so this guard cannot go vacuous if a later edit shrinks the capture: the raw (uncapped) render must already exceed the balanced cap, and it must carry 40 distinct file headers.
  const rawLineCount = eslintFilter.compress(CAPTURE_ESLINT_40_FILES, '', 1, ['eslint', 'src'], {}).split('\n').length
  const headerCount = (CAPTURE_ESLINT_40_FILES.match(/^\/home\/u\/proj\/src\/mod\d+\.js$/gm) ?? []).length

  it('the fixture is a real over-cap case: 442 raw lines from 40 distinct file headers', () => {
    expect(rawLineCount).toBeGreaterThan(200)
    expect(headerCount).toBe(40)
  })

  it('names every one of the 40 files instead of truncating to a head/tail slice', () => {
    const result = compressOutput(eslintFilter, CAPTURE_ESLINT_40_FILES, '', 1, ['eslint', 'src'], { compressionProfile: 'balanced' }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    for (let i = 0; i < 40; i++) expect(result).toContain(`/home/u/proj/src/mod${i}.js`)
    expect(result).toContain('✖ 360 problems (240 errors, 120 warnings)')
    expect(result).toContain('no-unused-vars')
    expect(result).toContain('no-undef')
    expect(result).toContain('eqeqeq')
    // Proves the one-line-per-file collapse (tier 2) actually fired rather than the errors-capped-per-rule form (tier 1): a tier-1 file still spans several lines (header, capped error lines, capped warning lines); tier 2 folds each file's whole rule/count breakdown onto the header's own line.
    expect(result).toMatch(/^\/home\/u\/proj\/src\/mod0\.js {2}\[token-goat: \d+ errors?: [\w-]+ ×\d+; \d+ warnings?: /m)
  })

  it('a small slice under the cap ships byte-identical to the uncapped render (the collapse never fires)', () => {
    const makeFile = (i: number): string => {
      const header = `/home/u/proj/src/small${i}.js`
      const errs = Array.from({ length: 6 }, (_, j) => `  ${j + 1}:7   error    'v${j}' is assigned a value but never used  no-unused-vars`)
      const warns = [
        "  7:5   warning  'a' is not defined                       no-undef",
        "  7:7   warning  Expected '===' and instead saw '=='      eqeqeq",
        "  7:15  warning  'console' is not defined                 no-undef",
      ]
      return [header, ...errs, ...warns].join('\n')
    }
    const threeFileText = [makeFile(0), makeFile(1), makeFile(2)].join('\n\n') + '\n\n✖ 27 problems (18 errors, 9 warnings)\n'
    const capped = compressOutput(eslintFilter, threeFileText, '', 1, ['eslint', 'src'], { compressionProfile: 'balanced' }).text
    const uncapped = eslintFilter.apply(threeFileText, '', 1, ['eslint', 'src']).text
    expect(capped).toBe(uncapped)
  })

  it('tier 1 alone (errors capped 3/rule/file, still one line per issue) keeps all 4 headers and names the elided count', () => {
    // FORMAT-DERIVED: hand-built from the stylish shape the capture above already validates (a "<loc> error <msg> <rule>" line and a "<header>" file line), not copied from any real eslint run. 4 files x 70 same-rule errors lands in the tier-1 band: too many lines for tier 0, but small enough (4 headers x ~4 lines) to fit tier 1 without needing the tier-2 collapse.
    const makeOverErrorFile = (i: number): string => {
      const header = `/home/u/proj/src/big${i}.js`
      const errs = Array.from({ length: 70 }, (_, j) => `  ${j + 1}:1   error    'x${j}' is assigned a value but never used  no-unused-vars`)
      return [header, ...errs].join('\n')
    }
    const fourFileText = Array.from({ length: 4 }, (_, i) => makeOverErrorFile(i)).join('\n\n') + '\n\n✖ 280 problems (280 errors, 0 warnings)\n'
    const result = compressOutput(eslintFilter, fourFileText, '', 1, ['eslint', 'src'], { compressionProfile: 'balanced' }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    for (let i = 0; i < 4; i++) expect(result).toContain(`/home/u/proj/src/big${i}.js`)
    expect(result).toContain('[token-goat: +67 more no-unused-vars errors]')
    expect((result.match(/no-unused-vars/g) ?? []).length).toBeGreaterThan(0)
    // The first three locations of each file's error survive verbatim before the marker takes over.
    expect(result).toContain("'x0' is assigned a value but never used")
    expect(result).toContain("'x1' is assigned a value but never used")
    expect(result).toContain("'x2' is assigned a value but never used")
  })
})

// --------------------------------------------------------------------------- MypyFilter ---------------------------------------------------------------------------

describe('MypyFilter', () => {
  it('matches mypy and dmypy', () => {
    expect(mypyFilter.matches(['mypy', 'src/'])).toBe(true)
    expect(mypyFilter.matches(['dmypy', 'run', '--', 'src/'])).toBe(true)
  })

  it('deduplicates repeated error messages keeping first 3', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/module.py:${i + 1}: error: Argument 1 to "foo" has incompatible type "str"; expected "int"`,
    )
    lines.push('Found 5 errors in 1 file (checked 10 source files)')
    const result = mypyFilter.apply(lines.join('\n'), '', 1, ['mypy'])
    expect(result.text).toContain('src/module.py:1:')
    expect(result.text).toContain('src/module.py:3:')
    expect(result.text).not.toContain('src/module.py:4:')
    expect(result.text).toMatch(/suppressed \d+ duplicate error/i)
    expect(result.text).toContain('Found 5 errors')
  })

  it('drops standalone [error-code] lines', () => {
    const input = 'src/x.py:1: error: bad [assignment]\n    [assignment]\n'
    const result = mypyFilter.apply(input, '', 1, ['mypy'])
    // Standalone [assignment] dropped
    expect(result.text.split('\n').filter((ln) => /^\s+\[assignment\]\s*$/.test(ln))).toHaveLength(0)
  })

  it('drops "See https://" note lines', () => {
    const input = 'src/x.py:1: note: See https://mypy.readthedocs.io\n'
    const result = mypyFilter.apply(input, '', 0, ['mypy'])
    expect(result.text).not.toContain('https://mypy.readthedocs.io')
  })

  const BS = String.fromCharCode(92)
  const runMypy = (capture: string, file = 'm.py') => mypyFilter.apply(capture.split('m.py').join(file), '', 1, ['mypy']).text
  const SHAPES: Array<[string, string, string]> = [
    ['plain', CAPTURE_MYPY_PLAIN, 'm.py'],
    ['pretty', CAPTURE_MYPY_PRETTY, 'm.py'],
    ['plain with a Windows path', CAPTURE_MYPY_PLAIN, `C:${BS}proj${BS}m.py`],
    ['pretty with a Windows path', CAPTURE_MYPY_PRETTY, `C:${BS}proj${BS}m.py`],
  ]

  describe.each(SHAPES)('real mypy 2.4.1 output, %s', (_label, capture, file) => {
    const out = () => runMypy(capture, file)

    it('keeps all 12 different revealed types', () => {
      const text = out()
      expect(text.split('\n').filter((l) => l.includes('Revealed type is'))).toHaveLength(12)
    })

    it('keeps all 6 undefined names', () => {
      const text = out()
      for (const n of 'abcdef') expect(text).toContain(`Name "undefined_${n}" is not defined`)
    })

    it('folds the same message on 30 lines with its count and every folded place', () => {
      const text = out()
      const kept = text.split('\n').filter((l) => l.includes('Unsupported operand types') && l.includes(': error:'))
      expect(kept).toHaveLength(3)
      expect(text).toContain('folded 27 more of')
      for (let n = 37; n <= 63; n++) expect(text).toContain(`${file}:${n}`)
      expect(text).toContain('Found 40 errors')
    })

    it('drops a folded message with its source and caret lines and keeps a shown one whole', () => {
      const text = out()
      const lines = text.split('\n')
      expect(lines.filter((l) => /^\s+\^~*\s*$/.test(l)).length).toBe(capture === CAPTURE_MYPY_PRETTY ? 12 : 0)
      expect(lines.filter((l) => l.startsWith('[arg-type]'))).toHaveLength(capture === CAPTURE_MYPY_PRETTY ? 3 : 0)
      expect(lines.filter((l) => l.startsWith(`${file}:15:`))).toEqual([])
    })

    it('drops the notes of a folded error with it and keeps the notes of a shown one', () => {
      const lines = out().split('\n').filter((l) => !l.startsWith('[token-goat'))
      expect(lines.filter((l) => l.includes('Following member(s)'))).toHaveLength(3)
      expect(lines.filter((l) => l.includes('def meth(self, x: int) -> str'))).toHaveLength(3)
    })
  })

  it('prints a pretty message whose wrapped text has no caret line instead of folding it', () => {
    const block = (n: number) => `m.py:${n}: error: Incompatible types in assignment (expression has type\n"int", variable has type "str")  [assignment]`
    const input = [1, 2, 3, 4, 5].map(block).join('\n') + '\nFound 5 errors in 1 file (checked 1 source file)'
    const text = mypyFilter.apply(input, '', 1, ['mypy']).text
    for (let n = 1; n <= 5; n++) expect(text).toContain(`m.py:${n}: error:`)
    expect(text.split('\n').filter((l) => l.startsWith('"int", variable'))).toHaveLength(5)
  })

  it('prints a line it cannot assign to a message', () => {
    const input = ['stray line one', 'm.py:1: error: bad thing  [misc]', '', 'stray line two', 'Found 1 error in 1 file (checked 1 source file)', 'stray line three'].join('\n')
    const text = mypyFilter.apply(input, '', 1, ['mypy']).text
    for (const s of ['stray line one', 'stray line two', 'stray line three']) expect(text).toContain(s)
  })
})

// --------------------------------------------------------------------------- PylintFilter ---------------------------------------------------------------------------

describe('PylintFilter', () => {
  it('matches pylint', () => {
    expect(pylintFilter.matches(['pylint', 'src/'])).toBe(true)
  })

  it('takes dispatch priority over generic linter for pylint', () => {
    // dispatch must select pylint, not 'linter' (registration order check)
    const selected = selectFilter(['pylint', 'src/'])
    expect(selected?.name).toBe('pylint')
  })

  it('deduplicates warning/convention/refactor codes beyond first 3', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/foo.py:${i + 1}:0: C0114 (C0114): Missing module docstring`,
    )
    lines.push('Your code has been rated at 8.00/10')
    const result = pylintFilter.apply(lines.join('\n'), '', 4, ['pylint', 'src/'])
    expect(result.text).toContain('src/foo.py:1:')
    expect(result.text).not.toContain('src/foo.py:4:')
    expect(result.text).toContain('Your code has been rated at')
  })

  it('always keeps E/F severity regardless of dedup count', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `src/foo.py:${i + 1}:0: E1101 (E1101): Module 'os' has no 'does_not_exist' member`,
    )
    const result = pylintFilter.apply(lines.join('\n'), '', 4, ['pylint', 'src/'])
    // All 6 E-severity lines kept
    expect(result.text).toContain('src/foo.py:6:')
  })

  it('recognises the message id in pylint default text format, where a colon follows it', () => {
    // Real pylint writes "{path}:{line}:{col}: {msg_id}: {msg} ({symbol})". A matcher requiring whitespace on both sides of the id matched nothing, so every issue landed in one "__unknown__" bucket per module: the per-code cap became a per-module cap, and the E/F always-keep rule never fired because "__unknown__"[0] is "_".
    const lines = [
      '************* Module e',
      'e.py:1:0: C0114: Missing module docstring (missing-module-docstring)',
      'e.py:6:8: C0209: Formatting a regular string which could be an f-string (consider-using-f-string)',
      'e.py:7:8: C0209: Formatting a regular string which could be an f-string (consider-using-f-string)',
      'e.py:8:8: C0209: Formatting a regular string which could be an f-string (consider-using-f-string)',
      "e.py:9:11: E0602: Undefined variable 'undefined_name' (undefined-variable)",
      'e.py:2:0: W0611: Unused import sys (unused-import)',
      'Your code has been rated at 0.00/10',
    ]
    const result = pylintFilter.apply(lines.join('\n'), '', 4, ['pylint', 'e.py'])
    expect(result.text).not.toContain('__unknown__')
    // The error and the unused-import warning sit past the third issue line, so a per-module bucket would have elided both.
    expect(result.text).toContain("e.py:9:11: E0602: Undefined variable 'undefined_name' (undefined-variable)")
    expect(result.text).toContain('e.py:2:0: W0611: Unused import sys (unused-import)')
    expect(result.text).toContain('e.py:8:8: C0209:')
  })

  it('caps per message id, not per module, on pylint default text format', () => {
    const lines = ['************* Module e']
    for (let i = 1; i <= 5; i++) {
      lines.push(`e.py:${i}:0: C0301: Line too long (95/88) (line-too-long)`)
    }
    lines.push('e.py:9:0: C0116: Missing function or method docstring (missing-function-docstring)')
    lines.push('Your code has been rated at 3.00/10')
    const result = pylintFilter.apply(lines.join('\n'), '', 4, ['pylint', 'e.py'])
    expect(result.text).toContain('e.py:3:0: C0301:')
    expect(result.text).not.toContain('e.py:4:0: C0301:')
    expect(result.text).toContain('+2 more C0301')
    // C0116 has its own bucket, so it survives even though five C0301 lines precede it.
    expect(result.text).toContain('e.py:9:0: C0116:')
  })

  it('drops separator lines', () => {
    const input = '------------------------------------\nYour code has been rated at 10/10\n'
    const result = pylintFilter.apply(input, '', 0, ['pylint'])
    expect(result.text).not.toContain('---')
    expect(result.text).toContain('10/10')
  })

  it('only emits module header when the module has kept issues', () => {
    const input = [
      '************* Module foo',
      'foo.py:1:0: C0114 (C0114): Missing module docstring',
      '************* Module bar',
      // no issues for bar
      'Your code has been rated at 9/10',
    ].join('\n')
    const result = pylintFilter.apply(input, '', 4, ['pylint', 'src/'])
    expect(result.text).toContain('Module foo')
    expect(result.text).not.toContain('Module bar')
  })

  it('reports the real elided count instead of a literal "+?"', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `src/foo.py:${i + 1}:0: C0114 (C0114): Missing module docstring`,
    )
    const result = pylintFilter.apply(lines.join('\n'), '', 4, ['pylint', 'src/'])
    expect(result.text).toContain('+3 more C0114')
    expect(result.text).not.toContain('+? more')
  })

  it('per-code cap is scoped per-module, not global across the whole run', () => {
    // Module A exhausts the C0301 cap on its own (4 issues -> 3 kept + placeholder). Module B comes after A and has its own C0301 issues, fewer than the cap. A global (unscoped) cap would treat B's issues as already over-cap and B's header would never flush, silently dropping B's entire section.
    const input = [
      '************* Module a',
      'a.py:1:0: C0301 (C0301): Line too long (90/88)',
      'a.py:2:0: C0301 (C0301): Line too long (90/88)',
      'a.py:3:0: C0301 (C0301): Line too long (90/88)',
      'a.py:4:0: C0301 (C0301): Line too long (90/88)',
      '************* Module b',
      'b.py:1:0: C0301 (C0301): Line too long (90/88)',
      'b.py:2:0: C0301 (C0301): Line too long (90/88)',
      'Your code has been rated at 7.00/10',
    ].join('\n')
    const result = pylintFilter.apply(input, '', 4, ['pylint', 'src/'])

    // Module A: header, first 3 kept issues, and its own placeholder.
    expect(result.text).toContain('Module a')
    expect(result.text).toContain('a.py:1:')
    expect(result.text).toContain('a.py:2:')
    expect(result.text).toContain('a.py:3:')
    expect(result.text).not.toContain('a.py:4:')
    expect(result.text).toContain('+1 more C0301')

    // Module B must not vanish: its header and both issues must appear, since neither is over B's own per-module cap.
    expect(result.text).toContain('Module b')
    expect(result.text).toContain('b.py:1:')
    expect(result.text).toContain('b.py:2:')
  })
})

// --------------------------------------------------------------------------- OxlintFilter ---------------------------------------------------------------------------

describe('OxlintFilter', () => {
  it('matches oxlint and oxc_linter', () => {
    expect(oxlintFilter.matches(['oxlint', 'src/'])).toBe(true)
    expect(oxlintFilter.matches(['oxc_linter', 'src/'])).toBe(true)
  })

  it('deduplicates per-rule issues beyond first 3', () => {
    const fileHeader = '  src/foo.ts'
    // Rule must be at the very end of the line (no trailing chars) for _OXLINT_RULE_RE
    const issues = Array.from(
      { length: 5 },
      (_, i) => `    × unused variable 'x${i}' (no-unused-vars)`,
    )
    const input = [fileHeader, ...issues].join('\n')
    const result = oxlintFilter.apply(input, '', 1, ['oxlint'])
    expect(result.text).toContain(issues[0])
    expect(result.text).toContain(issues[2])
    expect(result.text).not.toContain(issues[3])
    expect(result.text).toMatch(/more.*no-unused-vars/i)
  })

  it('drops location-pointer lines for suppressed issues', () => {
    const fileHeader = '  src/foo.ts'
    const issues = Array.from(
      { length: 5 },
      (_, i) => `    × unused variable${i} (no-unused-vars)`,
    )
    const locationLine = '  ╭─[src/foo.ts:4:1]'
    const input = [fileHeader, ...issues, locationLine].join('\n')
    const result = oxlintFilter.apply(input, '', 1, ['oxlint'])
    // location line follows a suppressed issue, must be dropped
    expect(result.text).not.toContain('╭─[src/foo.ts:4:1]')
  })

  it('reports the real elided count instead of a literal "+?"', () => {
    const fileHeader = '  src/foo.ts'
    const issues = Array.from(
      { length: 6 },
      (_, i) => `    × unused variable 'x${i}' (no-unused-vars)`,
    )
    const input = [fileHeader, ...issues].join('\n')
    const result = oxlintFilter.apply(input, '', 1, ['oxlint'])
    expect(result.text).toContain('+3 more')
    expect(result.text).not.toContain('+? more')
  })
})

// --------------------------------------------------------------------------- BiomeFilter ---------------------------------------------------------------------------

describe('BiomeFilter', () => {
  it('matches biome', () => {
    expect(biomeFilter.matches(['biome', 'check'])).toBe(true)
  })

  it('matches npx biome and @biomejs/biome', () => {
    expect(biomeFilter.matches(['npx', 'biome', 'check'])).toBe(true)
    expect(biomeFilter.matches(['npx', '@biomejs/biome', 'check'])).toBe(true)
  })

  it('does not match npx eslint', () => {
    expect(biomeFilter.matches(['npx', 'eslint', 'src/'])).toBe(false)
  })

  it('passes through short output unchanged (≤40 non-empty lines)', () => {
    const input = ['Found 2 diagnostics', '', 'Checked 3 files in 10ms'].join('\n')
    const result = biomeFilter.apply(input, '', 1, ['biome', 'check'])
    expect(result.text).toContain('Found 2 diagnostics')
    expect(result.text).toContain('Checked 3 files')
  })

  it('collapses repeated rule stanzas beyond first 3', () => {
    // Need > 40 non-empty lines to exceed the pass-through threshold. Each stanza: 1 rule line + 1 source line = 2 non-empty; 25 stanzas = 50 non-empty.
    const stanza = (n: number) =>
      [
        `  × lint/suspicious/noDoubleEquals ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
        `     ${n} │ if (a == b) {}`,
        '',
      ].join('\n')
    const prefix = Array.from({ length: 25 }, (_, i) => stanza(i + 1)).join('\n')
    const summary = 'Found 25 diagnostics\nChecked 1 file in 50ms'
    const input = prefix + '\n' + summary
    const result = biomeFilter.apply(input, '', 1, ['biome', 'check'])
    expect(result.text).toContain('Found 25 diagnostics')
    expect(result.text).toMatch(/more.*lint\/suspicious\/noDoubleEquals/i)
  })
})

// --------------------------------------------------------------------------- Generic LinterFilter ---------------------------------------------------------------------------

describe('LinterFilter (generic)', () => {
  it('matches pyright', () => {
    expect(linterFilter.matches(['pyright', 'src/'])).toBe(true)
  })

  it('matches stylelint and rome', () => {
    expect(linterFilter.matches(['stylelint', '**/*.css'])).toBe(true)
    expect(linterFilter.matches(['rome', 'check'])).toBe(true)
  })

  it('deduplication path: pyright dedupe-by-key keeps first 3 per diagnostic key', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `  src/x.ts:${i + 1} - error: Type 'string' is not assignable to type 'number'. (reportArgumentType)`,
    )
    const result = linterFilter.apply(lines.join('\n'), '', 1, ['pyright', 'src/'])
    // Keeps first 3 per diagnostic key and collapses the rest to a count
    expect(result.text).toContain('src/x.ts:1')
    expect(result.text).toContain('src/x.ts:3')
    expect(result.text).not.toContain('src/x.ts:4')
    expect(result.text).not.toContain('src/x.ts:5')
    expect(result.text).toContain('+2 more matching error')
  })

  describe('pyright keys on file and trailing rule', () => {
    // FORMAT-DERIVED: pyright's CLI prints `  <path>:<line>:<col> - error: <message> (<rule>)` and ends with `N errors, M warnings, K informations`; the rule-less line is a syntax error, which pyright prints with no trailing rule (read off pyright's docs, not captured here)
    const diag = (file: string, n: number, rule: string | null): string => `  ${file}:${n}:5 - error: Problem number ${n} in the code${rule ? ` (${rule})` : ''}`
    const run = (lines: string[]): string => linterFilter.apply(lines.join('\n'), '', 1, ['pyright', 'src/']).text

    it('shows three errors of each file for the same rule', () => {
      const lines = ['src/a.py', 'src/b.py'].flatMap((f) => Array.from({ length: 5 }, (_, i) => diag(f, i + 1, 'reportArgumentType')))
      const text = run(lines)
      for (const f of ['src/a.py', 'src/b.py']) for (const n of [1, 2, 3]) expect(text).toContain(`${f}:${n}:5`)
      expect(text).not.toContain('src/a.py:4:5')
      expect(text).not.toContain('src/b.py:5:5')
      expect(text).toContain('+2 more matching error in src/a.py (reportArgumentType)')
      expect(text).toContain('+2 more matching error in src/b.py (reportArgumentType)')
    })

    it('shows three errors per rule within one file', () => {
      const lines = [...Array.from({ length: 4 }, (_, i) => diag('src/a.py', i + 1, 'reportAttributeAccessIssue')), ...Array.from({ length: 4 }, (_, i) => diag('src/a.py', i + 11, 'reportCallIssue'))]
      const text = run(lines)
      for (const n of [1, 2, 3, 11, 12, 13]) expect(text).toContain(`src/a.py:${n}:5`)
      expect(text).not.toContain('src/a.py:4:5')
      expect(text).not.toContain('src/a.py:14:5')
    })

    it('does not collapse errors without a rule name across files', () => {
      const lines = ['src/a.py', 'src/b.py', 'src/c.py', 'src/d.py', 'src/e.py'].map((f) => diag(f, 1, null))
      const text = run(lines)
      for (const f of ['src/a.py', 'src/b.py', 'src/c.py', 'src/d.py', 'src/e.py']) expect(text).toContain(`${f}:1:5`)
      expect(text).not.toContain('more matching')
    })

    it('drops and keeps a multi-line error together with its lines, keyed by the rule on its last line', () => {
      const text = run(CAPTURE_PYRIGHT_MULTILINE.split('\n'))
      const lines = text.split('\n')
      const headers = lines.filter((l) => l.includes(' - error: Argument of type'))
      expect(headers).toHaveLength(3)
      expect(headers.every((l) => l.includes(':19:5') || l.includes(':20:5') || l.includes(':21:5'))).toBe(true)
      expect(lines.filter((l) => l.includes('Type "(x: str) -> str" is not assignable'))).toHaveLength(3)
      expect(lines.filter((l) => l.includes('is not assignable to "str" (reportArgumentType)'))).toHaveLength(3)
      expect(text).not.toContain('Literal[\'x\']')
      expect(text).not.toContain('Literal[\'d\']')
      expect(text).toContain('+5 more matching error in /home/u/proj/p.py (reportArgumentType)')
    })

    it('keeps the errors of other rules in the same capture whole', () => {
      const text = run(CAPTURE_PYRIGHT_MULTILINE.split('\n'))
      expect(text).toContain('error: "undefined_name" is not defined (reportUndefinedVariable)')
      expect(text).toContain('declared type "int"')
      expect(text).toContain('"Literal[\'s\']" is not assignable to "int" (reportAssignmentType)')
      expect(text).toContain('10 errors, 0 warnings, 0 informations')
    })

    it('keeps the summary line and still shrinks one noisy file', () => {
      const lines = [...Array.from({ length: 30 }, (_, i) => diag('src/a.py', i + 1, 'reportArgumentType')), '30 errors, 0 warnings, 0 informations ']
      const text = run(lines)
      expect(text).toContain('30 errors, 0 warnings, 0 informations')
      expect(text.split('\n').length).toBeLessThan(10)
    })
  })

  it('stanza path (stylelint/rome): emits each file header exactly once across a mid-stanza non-issue line', () => {
    // Regression: the earlier port pushed the file header both when flushing accumulated rules at a non-issue line AND again at end-of-stanza, so a stanza with issues -> separator -> more issues duplicated the header. Python's _compress_eslint_stanza emits the header exactly once. The stanza header must match _ESLINT_FILE_RE (js/ts/jsx/tsx/...), so use a .tsx path even though stylelint also runs on CSS — the stanza format is keyed on the JS/TS-style file header line, matching the Python original.
    const input = [
      'src/component.tsx',
      '  1:1  error  Expected indentation of 2 spaces  indentation',
      '  2:5  error  Expected indentation of 2 spaces  indentation',
      '  --- separator (non-issue) ---',
      '  3:1  warning  Unexpected unknown unit  unit-no-unknown',
    ].join('\n')
    const result = linterFilter.apply(input, '', 1, ['stylelint', 'src/'])
    const headerCount = (result.text.match(/src\/component\.tsx/g) ?? []).length
    expect(headerCount).toBe(1)
    // The non-issue separator line is preserved (kept in place, not dropped).
    expect(result.text).toContain('--- separator (non-issue) ---')
    // Both rules survive (each under its keep-3 cap).
    expect(result.text).toContain('unit-no-unknown')
    // The header must lead the block, before any of its own violation/separator lines.
    const outLines = result.text.split('\n')
    const headerLine = outLines.findIndex((l) => l.includes('src/component.tsx'))
    const firstIssueOrSep = outLines.findIndex((l) => l.includes('indentation') || l.includes('separator'))
    expect(headerLine).toBeGreaterThanOrEqual(0)
    expect(headerLine).toBeLessThan(firstIssueOrSep)
  })
})

// --------------------------------------------------------------------------- GolangciLintFilter ---------------------------------------------------------------------------

describe('GolangciLintFilter', () => {
  it('matches golangci-lint', () => {
    expect(golangciFilter.matches(['golangci-lint', 'run'])).toBe(true)
  })

  it('matches npx golangci-lint', () => {
    expect(golangciFilter.matches(['npx', 'golangci-lint', 'run'])).toBe(true)
  })

  it('deduplicates file/linter pairs beyond first 3', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `pkg/foo.go:${i + 10}: unused variable x (unused)`,
    )
    const result = golangciFilter.apply(lines.join('\n'), '', 1, ['golangci-lint', 'run'])
    expect(result.text).toContain('pkg/foo.go:10:')
    expect(result.text).toContain('pkg/foo.go:12:')
    expect(result.text).not.toContain('pkg/foo.go:13:')
    expect(result.text).toMatch(/\+\d+ more unused issues in pkg\/foo\.go omitted/)
  })

  it('drops structured-log noise lines', () => {
    const input = [
      'time=2024-01-01T00:00:00Z level=info msg="Running linters"',
      'pkg/foo.go:1: unused (unused)',
      'golangci-lint version 1.55.0',
    ].join('\n')
    const result = golangciFilter.apply(input, '', 1, ['golangci-lint', 'run'])
    expect(result.text).not.toContain('time=2024')
    expect(result.text).not.toContain('golangci-lint version')
    expect(result.text).toContain('pkg/foo.go:1:')
  })

  // golangci-lint runs with --print-issued-lines=true by default, so every issue is followed by the offending source line and a caret line. The filter used to have no concept of that block: it fell through the unmatched-line branch and was kept verbatim, which both nullified the compression and left the context of collapsed issues orphaned under the "+N more omitted" placeholder. Format below is real golangci-lint 2.12.2 output.
  it('drops the issued-lines block and does not orphan the context of a collapsed issue', () => {
    const input = [
      'main.go:11:16: Error return value of `f0.Close` is not checked (errcheck)',
      '\tdefer f0.Close()',
      '\t              ^',
      'main.go:13:16: Error return value of `f1.Close` is not checked (errcheck)',
      '\tdefer f1.Close()',
      '\t              ^',
      'main.go:15:16: Error return value of `f2.Close` is not checked (errcheck)',
      '\tdefer f2.Close()',
      '\t              ^',
      'main.go:17:16: Error return value of `f3.Close` is not checked (errcheck)',
      '\tdefer f3.Close()',
      '\t              ^',
      'main.go:19:16: Error return value of `f4.Close` is not checked (errcheck)',
      '\tdefer f4.Close()',
      '\t              ^',
      '6 issues:',
      '* errcheck: 5',
    ].join('\n')
    const result = golangciFilter.apply(input, '', 1, ['golangci-lint', 'run', './...'])
    expect(result.text.split('\n')).toEqual([
      'main.go:11:16: Error return value of `f0.Close` is not checked (errcheck)',
      'main.go:13:16: Error return value of `f1.Close` is not checked (errcheck)',
      'main.go:15:16: Error return value of `f2.Close` is not checked (errcheck)',
      '[token-goat: +2 more errcheck issues in main.go omitted]',
      '6 issues:',
      '* errcheck: 5',
      '[token-goat: dropped 10 redundant source-context/caret lines; collapsed 2 issues (1 file/linter groups exceeded 3)]',
    ])
  })

  it('keeps an unmatched line that only looks like a caret when no issue precedes it', () => {
    const input = ['\t              ^', 'main.go:11:16: bad thing (errcheck)', 'trailing note'].join('\n')
    const result = golangciFilter.apply(input, '', 1, ['golangci-lint', 'run', './...'])
    expect(result.text.split('\n')).toEqual([
      '\t              ^',
      'main.go:11:16: bad thing (errcheck)',
      'trailing note',
    ])
  })
})

// --------------------------------------------------------------------------- PhpStanFilter ---------------------------------------------------------------------------

describe('PhpStanFilter', () => {
  it('matches phpstan and psalm', () => {
    expect(phpstanFilter.matches(['phpstan', 'analyse'])).toBe(true)
    expect(phpstanFilter.matches(['psalm'])).toBe(true)
  })

  it('matches phpstan.phar and psalm.phar', () => {
    expect(phpstanFilter.matches(['phpstan.phar', 'analyse'])).toBe(true)
    expect(phpstanFilter.matches(['psalm.phar'])).toBe(true)
  })

  it('phpstan: deduplicates per-file row messages beyond first 3', () => {
    const header = ' Line  src/foo.php'
    const rows = Array.from(
      { length: 5 },
      (_, i) => `  ${i + 1}  Undefined variable: $foo`,
    )
    const summary = ' [ERROR] Found 5 errors'
    const input = [header, ...rows, summary].join('\n')
    const result = phpstanFilter.apply(input, '', 1, ['phpstan', 'analyse'])
    // first 3 kept
    expect(result.text).toContain('  1  Undefined variable')
    expect(result.text).toContain('  3  Undefined variable')
    // Summary always kept
    expect(result.text).toContain('[ERROR]')
  })

  // FORMAT-DERIVED: the identifier continuation line comes from phpstan-src's TableErrorFormatter, which appends `"\n" . '🪪  ' . $error->getIdentifier()` to the message inside one table cell; Symfony's Table helper renders that newline as a row with an empty Line column. Read off that formatter, not off this filter's regexes.
  it('phpstan: drops the identifier line belonging to a row it just deduplicated', () => {
    const header = ' Line  src/foo.php'
    const rows = Array.from({ length: 6 }, (_, i) => [
      `  ${i + 1}  Call to an undefined method Foo::bar().`,
      '       🪪  method.notFound',
    ]).flat()
    const input = [header, ...rows, ' [ERROR] Found 6 errors'].join('\n')
    const result = phpstanFilter.apply(input, '', 1, ['phpstan', 'analyse'])
    const lines = result.text.split('\n')
    // Three rows survive dedup, so three identifier lines do. Pre-fix all six survived, stacking four identical stamps under the last kept line number -- less readable than the raw output.
    expect(lines.filter((l) => l.includes('method.notFound'))).toHaveLength(3)
    // Must not drop: the identifier still has to follow every row that was kept.
    expect(lines.filter((l) => l.includes('Call to an undefined method'))).toHaveLength(3)
    expect(result.text).toContain('duplicate errors in src/foo.php')
  })

  it('phpstan: keeps the warnings table that follows a deduplicated last row', () => {
    const input = [
      ' Line  src/foo.php',
      ...Array.from({ length: 4 }, (_, i) => `  ${i + 1}  Same error`),
      ' ----------------',
      '        Warning',
      ' ----------------',
      '        Configuration is deprecated',
      ' ----------------',
      ' [ERROR] Found 4 errors and 1 warning',
    ].join('\n')
    const result = phpstanFilter.apply(input, '', 1, ['phpstan', 'analyse'])
    // PHPStan prints warnings in a table of their own, with no Line column and so no numbered row to re-arm the continuation rule on. The 4th error row is deduped away, so without resetting at the separator the entire warnings table reads as its continuation and disappears -- while the summary keeps counting the warning.
    expect(result.text).toContain('Configuration is deprecated')
    expect(result.text).toContain('Found 4 errors and 1 warning')
  })

  it('psalm: drops progress lines', () => {
    const input = [
      'Scanning files...',
      'Analyzing files...',
      'ERROR: UndefinedVariable - src/foo.php:10',
      'Checked 1 file',
    ].join('\n')
    const result = phpstanFilter.apply(input, '', 1, ['psalm'])
    expect(result.text).not.toContain('Scanning files')
    expect(result.text).not.toContain('Analyzing files')
    expect(result.text).toContain('UndefinedVariable')
  })

  it('preserves a file path containing a space in the duplicate-count message', () => {
    const header = ' Line  src/my project/foo.php'
    const rows = Array.from(
      { length: 5 },
      (_, i) => `  ${i + 1}  Undefined variable: $foo`,
    )
    const summary = ' [ERROR] Found 5 errors'
    const input = [header, ...rows, summary].join('\n')
    const result = phpstanFilter.apply(input, '', 1, ['phpstan', 'analyse'])
    // A naive split(' ', 2) on the header would truncate the path at the first space, reporting "src/my" instead of the full path.
    expect(result.text).toContain('duplicate errors in src/my project/foo.php')
  })
})

// --------------------------------------------------------------------------- SwiftLintFilter (makeLinterFilter factory) ---------------------------------------------------------------------------

describe('SwiftLintFilter (factory)', () => {
  it('matches swiftlint', () => {
    expect(swiftlintFilter.matches(['swiftlint'])).toBe(true)
  })

  it('always keeps error/serious severity regardless of count', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/foo.swift:${i + 1}:1: error: Force cast usage is discouraged. (force_cast)`,
    )
    const result = swiftlintFilter.apply(lines.join('\n'), '', 2, ['swiftlint'])
    // All errors kept
    expect(result.text).toContain('src/foo.swift:5:')
  })

  it('deduplicates warnings by rule beyond first 3, emits collapse note', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/foo.swift:${i + 1}:1: warning: Trailing whitespace violation (trailing_whitespace)`,
    )
    lines.push('Done linting! The source files linted had no violations')
    const result = swiftlintFilter.apply(lines.join('\n'), '', 0, ['swiftlint'])
    expect(result.text).toContain('src/foo.swift:1:')
    expect(result.text).toContain('src/foo.swift:3:')
    expect(result.text).not.toContain('src/foo.swift:4:')
    expect(result.text).toMatch(/\+2 more trailing_whitespace warnings elided/)
    // Summary line emitted last
    const lines2 = result.text.split('\n').filter((ln) => ln.trim())
    const lastLine = lines2[lines2.length - 1]!
    expect(lastLine).toMatch(/Done linting/i)
  })

  it('drops progress lines and counts them', () => {
    const input = [
      'Linting Swift files at path src/',
      "Linting 'Foo.swift'",
      'src/Foo.swift:1:1: warning: Force try (force_try)',
    ].join('\n')
    const result = swiftlintFilter.apply(input, '', 2, ['swiftlint'])
    expect(result.text).not.toContain('Linting Swift files')
    expect(result.text).toContain('force_try')
  })
})

// --------------------------------------------------------------------------- BlackIsortFilter ---------------------------------------------------------------------------

describe('BlackIsortFilter', () => {
  it('matches black and isort', () => {
    expect(blackIsortFilter.matches(['black', '.'])).toBe(true)
    expect(blackIsortFilter.matches(['isort', '.'])).toBe(true)
  })

  it('black: samples first 5 reformatted lines and notes the rest', () => {
    const lines = Array.from({ length: 8 }, (_, i) => `reformatted src/file${i}.py`)
    lines.push('All done! ✨ 🍰 ✨\n8 files reformatted, 0 files left unchanged')
    const result = blackIsortFilter.apply(lines.join('\n'), '', 0, ['black', '.'])
    // First 5 sample
    expect(result.text).toContain('reformatted src/file0.py')
    expect(result.text).toContain('reformatted src/file4.py')
    expect(result.text).not.toContain('reformatted src/file5.py')
    expect(result.text).toMatch(/\+3 more reformatted/)
    expect(result.text).toContain('All done!')
  })

  it('isort: samples first 5 fixing lines and notes the rest', () => {
    const lines = Array.from({ length: 7 }, (_, i) => `Fixing src/file${i}.py`)
    const result = blackIsortFilter.apply(lines.join('\n'), '', 0, ['isort', '.'])
    expect(result.text).toContain('Fixing src/file0.py')
    expect(result.text).toContain('Fixing src/file4.py')
    expect(result.text).not.toContain('Fixing src/file5.py')
    expect(result.text).toMatch(/\+2 more fixed/)
  })
})

// --------------------------------------------------------------------------- PrettierFilter ---------------------------------------------------------------------------

describe('PrettierFilter', () => {
  it('matches prettier', () => {
    expect(prettierFilter.matches(['prettier', '--write', '.'])).toBe(true)
  })

  it('matches npx prettier and pnpx prettier', () => {
    expect(prettierFilter.matches(['npx', 'prettier', '--write', '.'])).toBe(true)
    expect(prettierFilter.matches(['pnpx', 'prettier', '--write', '.'])).toBe(true)
  })

  it('does not match npx eslint', () => {
    expect(prettierFilter.matches(['npx', 'eslint'])).toBe(false)
  })

  it('samples changed files and drops unchanged', () => {
    const lines = [
      'src/a.ts 10ms',
      'src/b.ts (unchanged)',
      'src/c.ts 8ms',
      'src/d.ts (unchanged)',
      'Code style issues found in 2 files. Forgot to run Prettier?',
    ]
    const result = prettierFilter.apply(lines.join('\n'), '', 1, ['prettier', '--check', '.'])
    expect(result.text).toContain('src/a.ts')
    expect(result.text).toContain('src/c.ts')
    expect(result.text).not.toContain('src/b.ts')
    expect(result.text).not.toContain('src/d.ts')
    expect(result.text).toMatch(/dropped 2 unchanged/)
    expect(result.text).toContain('Code style issues found')
  })

  // HAND-DERIVED: without --write/--check/--list-different prettier prints the formatted source itself; a source line that is one dotted word (`a.b`, `x.y.z`) has the shape of a file-list line and was moved to the top.
  it('never reorders the source prettier prints', () => {
    const source = ['import a from "a"', 'a.b', 'const x = 1', 'x.y.z', 'export default x'].join('\n')
    for (const argv of [['prettier', 'src/a.ts'], ['npx', 'prettier', '--stdin-filepath', 'a.ts']]) {
      const result = prettierFilter.apply(source, '', 0, argv)
      expect(result.text, argv.join(' ')).toBe(source)
    }
  })

  it('still moves the changed-file list of --write below the sampled files', () => {
    const result = prettierFilter.apply('src/a.ts 10ms\nnote line\nsrc/b.ts 8ms', '', 0, ['prettier', '--write', '.'])
    expect(result.text.split('\n').slice(0, 2)).toEqual(['src/a.ts 10ms', 'src/b.ts 8ms'])
  })
})

// --------------------------------------------------------------------------- KtlintFilter ---------------------------------------------------------------------------

describe('KtlintFilter', () => {
  it('matches ktlint', () => {
    expect(ktlintFilter.matches(['ktlint'])).toBe(true)
  })

  it('deduplicates plain-text warning lines by rule', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/Foo.kt:${i + 1}:1: warning: Exceeded max line length (standard:max-line-length)`,
    )
    const result = ktlintFilter.apply(lines.join('\n'), '', 1, ['ktlint'])
    expect(result.text).toContain('src/Foo.kt:1:')
    expect(result.text).toContain('src/Foo.kt:3:')
    expect(result.text).not.toContain('src/Foo.kt:4:')
    expect(result.text).toMatch(/more standard:max-line-length warnings/)
  })

  it('always keeps error-severity lines', () => {
    const lines = Array.from(
      { length: 5 },
      (_, i) => `src/Foo.kt:${i + 1}:1: error: Unexpected semicolon (standard:no-semi)`,
    )
    const result = ktlintFilter.apply(lines.join('\n'), '', 1, ['ktlint'])
    // All errors kept regardless of count
    expect(result.text).toContain('src/Foo.kt:5:')
  })

  it('drops checkstyle XML wrapper tags', () => {
    const input = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<checkstyle version="8.0">',
      '<file name="src/Foo.kt">',
      '  <error line="1" column="1" severity="warning" message="test" source="standard:no-semi"/>',
      '</file>',
      '</checkstyle>',
    ].join('\n')
    const result = ktlintFilter.apply(input, '', 1, ['ktlint'])
    expect(result.text).not.toContain('<?xml')
    expect(result.text).not.toContain('<checkstyle')
    expect(result.text).toContain('standard:no-semi')
  })

  it('plain-text format: reports the real elided count instead of a literal "+?"', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `src/Foo.kt:${i + 1}:1: warning: Exceeded max line length (standard:max-line-length)`,
    )
    const result = ktlintFilter.apply(lines.join('\n'), '', 1, ['ktlint'])
    expect(result.text).toContain('+3 more standard:max-line-length warnings')
    expect(result.text).not.toContain('+? more')
  })

  it('checkstyle format: reports the real elided count instead of a literal "+?"', () => {
    const lines = Array.from(
      { length: 6 },
      (_, i) => `  <error line="${i + 1}" column="1" severity="warning" message="test" source="standard:no-semi"/>`,
    )
    const result = ktlintFilter.apply(lines.join('\n'), '', 1, ['ktlint'])
    expect(result.text).toContain('+3 more standard:no-semi violations')
    expect(result.text).not.toContain('+? more')
  })
})

// --------------------------------------------------------------------------- CppcheckFilter ---------------------------------------------------------------------------

describe('CppcheckFilter', () => {
  it('matches cppcheck', () => {
    expect(cppcheckFilter.matches(['cppcheck', 'src/'])).toBe(true)
  })

  it('collapses checking progress lines and keeps diagnostics', () => {
    const lines = [
      'Checking src/foo.cpp...',
      'Checking src/bar.cpp...',
      '[src/foo.cpp:10]: (error) Null pointer dereference',
      '1/2 files checked 50% done',
      '2/2 files checked 100% done',
    ]
    const result = cppcheckFilter.apply(lines.join('\n'), '', 1, ['cppcheck', 'src/'])
    expect(result.text).toContain('[src/foo.cpp:10]')
    expect(result.text).not.toContain('Checking src/foo.cpp')
    expect(result.text).toMatch(/collapsed.*Checking.*progress/)
  })
})

// --------------------------------------------------------------------------- ClangTidyFilter ---------------------------------------------------------------------------

describe('ClangTidyFilter', () => {
  it('matches clang-tidy and run-clang-tidy', () => {
    expect(clangTidyFilter.matches(['clang-tidy', 'src/foo.cpp'])).toBe(true)
    expect(clangTidyFilter.matches(['run-clang-tidy', '-p', 'build/'])).toBe(true)
  })

  it('collapses warnings-generated count lines', () => {
    const lines = [
      'src/foo.cpp:10:5: warning: use of old-style cast [google-readability-casting]',
      '5 warnings generated.',
      'src/bar.cpp:20:1: warning: use of old-style cast [google-readability-casting]',
      '3 warnings generated.',
    ]
    const result = clangTidyFilter.apply(lines.join('\n'), '', 1, ['clang-tidy'])
    expect(result.text).toContain('src/foo.cpp:10:')
    expect(result.text).not.toContain('warnings generated.')
    expect(result.text).toMatch(/collapsed \d+ total.*warnings generated/i)
  })

  it('keeps only first context block per diagnostic, drops subsequent caret lines', () => {
    // Context lines must have ≥4 leading spaces (^\s{4,}\S) or be pure caret/tilde lines. We test with pure caret/tilde lines (^\s+[\^~]+\s*$), two per diagnostic.
    const lines = [
      'src/foo.cpp:10:5: warning: unsigned comparison [some-check]',
      '    ^~~~~~~~~~~~',  // first context line: matches ^\s+\^[~^]*\s*$ → kept
      '    ~~~~~~~~~~~',   // second context line: matches ^\s+~+\s*$ → dropped
    ]
    const result = clangTidyFilter.apply(lines.join('\n'), '', 1, ['clang-tidy'])
    expect(result.text).toContain('src/foo.cpp:10:5:')
    expect(result.text).toContain('^~~~~~~~~~~~')
    // The second (tilde-only) context line must be absent — the caret line itself also contains '~~~~~~~~~~~' so we check for the standalone tilde prefix with leading spaces
    expect(result.text).not.toContain('\n    ~~~~~~~~~~~')
    expect(result.text).toMatch(/dropped \d+ redundant source-context/)
  })
})

// --------------------------------------------------------------------------- Dispatch integration ---------------------------------------------------------------------------

describe('detectFromCommand (linter dispatch)', () => {
  it('detects eslint src/ as the eslint filter', () => {
    const r = detectFromCommand('eslint src/')
    expect(r?.filter.name).toBe('eslint')
  })

  it('detects ruff check . as the ruff filter', () => {
    const r = detectFromCommand('ruff check .')
    expect(r?.filter.name).toBe('ruff')
  })

  it('detects npx tsc --noEmit as tsc filter', () => {
    const r = detectFromCommand('npx tsc --noEmit')
    expect(r?.filter.name).toBe('tsc')
  })

  it('detects mypy src/ as the mypy filter', () => {
    const r = detectFromCommand('mypy src/')
    expect(r?.filter.name).toBe('mypy')
  })

  it('detects golangci-lint run as golangci-lint filter', () => {
    const r = detectFromCommand('golangci-lint run')
    expect(r?.filter.name).toBe('golangci-lint')
  })

  it('detects npx prettier --write . as prettier filter', () => {
    const r = detectFromCommand('npx prettier --write .')
    expect(r?.filter.name).toBe('prettier')
  })

  it('detects cppcheck src/ as cppcheck filter', () => {
    const r = detectFromCommand('cppcheck src/')
    expect(r?.filter.name).toBe('cppcheck')
  })
})

// --------------------------------------------------------------------------- Residue regressions: pylint's over-cap placeholder and note pluralisation, and clang-tidy's translation-unit extension list. ---------------------------------------------------------------------------

describe('PylintFilter over-cap placeholder, driven from the real 4.0.7 capture', () => {
  // Expectations derived from the fixture, not from the filter: `grep -c '^service.py.*C0209'` is 14 and the cap keeps 3, so 11 are elided; `grep -c '^service.py.*W0611'` is 4, so 1 is elided. The symbolic names are the trailing parenthesised token on those same lines.
  const raw = readFileSync(
    join(__dirname, 'fixtures', 'tool_output', 'pylint-4.0.7-run.txt'),
    'utf-8',
  )
  const detected = detectFromCommand('pylint service.py worker.py')
  const body = detected!.filter.compress(raw, '', 4, detected!.argv)
  const markers = body.split('\n').filter((l) => l.includes('[token-goat:'))

  it('selects the pylint filter for the capture', () => {
    expect(detected?.filter.name).toBe('pylint')
  })

  it('names the symbolic message, not a slice of the numeric code', () => {
    expect(markers).toEqual([
      '[token-goat: +11 more C0209 (consider-using-f-string); disable via TOKEN_GOAT_BASH_COMPRESS]',
      '[token-goat: +1 more W0611 (unused-import); disable via TOKEN_GOAT_BASH_COMPRESS]',
      '[token-goat: +11 more C0209 (consider-using-f-string); disable via TOKEN_GOAT_BASH_COMPRESS]',
      '[token-goat: +1 more W0611 (unused-import); disable via TOKEN_GOAT_BASH_COMPRESS]',
      '[token-goat: deduplicated 24 repeated-code issue lines; dropped 1 separator line]',
    ])
  })

  it('writes the count note in the singular when exactly one line was dropped', () => {
    // The capture carries exactly one dashed rule (`grep -c '^-\{10,\}$'` is 1), so "separator lines" was wrong on real output, not only on a contrived one.
    expect(markers.at(-1)).toContain('dropped 1 separator line]')
    expect(markers.at(-1)).not.toContain('separator lines')
  })

  it('falls back to the bare code when the line carries no symbolic name', () => {
    // Control for over-fixing: a message id with no trailing (symbol) must render as '+N more R0801', never as an empty or invented parenthetical.
    const lines = ['************* Module m']
    for (let i = 1; i <= 5; i++) lines.push('m.py:' + i + ':0: R0801: Similar lines in 2 files')
    const out = detected!.filter.compress(lines.join('\n'), '', 4, detected!.argv)
    expect(out).toContain('[token-goat: +2 more R0801; disable via TOKEN_GOAT_BASH_COMPRESS]')
  })

  it('still pluralises a count above one', () => {
    const twoSeparators = raw + '\n----------------------------------\n'
    const out = detected!.filter.compress(twoSeparators, '', 4, detected!.argv)
    expect(out).toContain('dropped 2 separator lines]')
  })
})

describe('ClangTidyFilter diagnostic matcher covers every translation unit clang accepts', () => {
  const f = filterByName('clang-tidy')
  const argv = ['clang-tidy', 'kernel.cu']

  const diagBlock = (path: string): string =>
    [
      `${path}:12:7: warning: do not use pointer arithmetic [cppcoreguidelines-pro-bounds-pointer-arithmetic]`,
      '    int v = *(base + i);',
      '            ^',
      '    ~~~~~~~~',
    ].join('\n')

  for (const ext of ['cu', 'cuh', 'tcc', 'inl', 'm', 'mm']) {
    it(`opens a diagnostic context on a .${ext} file and collapses its source/caret block`, () => {
      const out = f.compress(diagBlock(`src/kernel.${ext}`), '', 1, argv)
      expect(out).toContain(`src/kernel.${ext}:12:7: warning: do not use pointer arithmetic`)
      expect(out).toContain('    int v = *(base + i);')
      expect(out).not.toContain('    ~~~~~~~~')
      expect(out).toContain('dropped 2 redundant source-context/caret lines')
    })
  }

  it('leaves a non-translation-unit path alone, so the widened list is not a wildcard', () => {
    // Control for over-fixing: relaxing the extension group to `.+` would make this a diagnostic too and collapse its indented block. It must stay whole.
    const out = f.compress(diagBlock('notes/design.txt'), '', 1, ['clang-tidy', 'notes/design.txt'])
    expect(out).toContain('    ~~~~~~~~')
    expect(out).not.toContain('redundant source-context/caret lines')
  })
})

// --------------------------------------------------------------------------- PhpStanFilter / psalm: the verdict line and INFO diagnostics ---------------------------------------------------------------------------

describe('PhpStanFilter psalm keeps a diagnostic together with its code line', () => {
  // FORMAT-DERIVED from vimeo/psalm src/Psalm/Internal/Report/ConsoleIssueFormatter.php (master, read 2026-12-29): formatIssueHeader prints `SEVERITY: Type - file:line:col - message (see link)`, the snippet follows on the next line, and createParts ends every issue with a blank line. Psalm is not installed here, so this is not a capture.
  const issue = (type: string, n: number, code: string): string[] => [`ERROR: ${type} - src/a.php:${n}:5 - Problem ${n} (see https://psalm.dev/${n})`, code, '']
  const run = (lines: string[]): string => phpstanFilter.apply(lines.join('\n'), '', 2, ['psalm']).text

  it('drops the code line of a collapsed diagnostic with its header and keeps the code line of a shown one', () => {
    const lines = [1, 2, 3, 4, 5].flatMap((n) => issue('UndefinedVariable', n, `echo $v${n};`))
    const text = run([...lines, 'Found 5 errors'])
    for (const n of [1, 2, 3]) expect(text).toContain(`echo $v${n};`)
    for (const n of [4, 5]) expect(text).not.toContain(`echo $v${n};`)
    expect(text).toContain('Found 5 errors')
    expect(text).toContain('collapsed +2 more UndefinedVariable occurrences')
  })

  it('keeps the code line under its own header when another issue type follows a collapsed run', () => {
    const lines = [...[1, 2, 3, 4].flatMap((n) => issue('UndefinedVariable', n, `echo $v${n};`)), ...issue('NullReference', 9, '$obj->go();')]
    const out = run(lines).split('\n')
    expect(out[out.indexOf(out.find((l) => l.includes('NullReference'))!) + 1]).toBe('$obj->go();')
    expect(out).not.toContain('echo $v4;')
  })

  it('keeps a line after a header that is a verdict, not a code line', () => {
    const text = run([...[1, 2, 3, 4].flatMap((n) => issue('UndefinedVariable', n, `echo $v${n};`)).slice(0, -1), 'Found 4 errors'])
    expect(text).toContain('Found 4 errors')
  })
})

describe('PhpStanFilter psalm verdict', () => {
  // HAND-DERIVED. CAPTURE was impossible: psalm and PHP are not installed on this machine and this loop is forbidden from making network requests to install either. The input is not copied from psalm and it is not written from the matcher it exercises. It is written from the *other* regex in the same function: `_PSALM_PROGRESS_RE` enumerates `No errors` and `Found \d+ error` by name as shapes it expects psalm to print, and then routes both into the dropped-as-progress branch. So whatever psalm's exact wording is, the filter's own stated recognition of a verdict line is what discards it, and that is what these cases pin. The severity case is the same shape: `_PSALM_ERROR_RE` lists INFO as a diagnostic severity alongside ERROR and FATAL, while `_PSALM_PROGRESS_RE` matched a leading `INFO:` first and dropped it, so the two regexes in one function disagreed about what an INFO line is.
  it('psalm: keeps the "No errors found!" verdict of a clean run', () => {
    const input = ['Scanning files...', 'Analyzing files...', 'No errors found!'].join('\n')
    const result = phpstanFilter.apply(input, '', 0, ['psalm'])
    // Must-not-drop: the one line the reader ran psalm to see.
    expect(result.text).toContain('No errors found!')
    expect(result.text).not.toContain('Scanning files')
  })

  it('psalm: keeps a "Found N errors" verdict line', () => {
    const input = ['Scanning files...', 'ERROR: UndefinedVariable - src/foo.php:10', 'Found 1 error'].join('\n')
    const result = phpstanFilter.apply(input, '', 2, ['psalm'])
    // Must-not-drop: the count, and the diagnostic it counts.
    expect(result.text).toContain('Found 1 error')
    expect(result.text).toContain('UndefinedVariable')
  })

  it('psalm: keeps INFO-severity diagnostics instead of dropping them as progress noise', () => {
    const input = [
      'Scanning files...',
      'ERROR: UndefinedVariable - src/foo.php:10',
      'INFO: MissingReturnType - src/foo.php:12',
      'INFO: PossiblyUndefinedVariable - src/bar.php:3',
      'No errors found!',
    ].join('\n')
    const result = phpstanFilter.apply(input, '', 2, ['psalm'])
    // Must-not-drop: both INFO diagnostics and the error, each naming its own issue type.
    expect(result.text).toContain('MissingReturnType')
    expect(result.text).toContain('PossiblyUndefinedVariable')
    expect(result.text).toContain('UndefinedVariable')
    expect(result.text).not.toContain('Scanning files')
  })
})
