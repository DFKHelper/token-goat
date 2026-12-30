// The eslint filter dropped a file-name line and its body when no issue line followed it (type errors, a stack trace), and read an `-f json` report only when it was the whole output, so a script runner banner in front left it uncompressed.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LINTER_FILTERS, TOOL_FILTERS } from '../src/tool_filters/index.js'
import { CAPTURE_ESLINT_JSON_AFTER_NPM_BANNER } from './fixtures/eslint_json_banner_capture.js'

const eslintFilter = [...TOOL_FILTERS, ...LINTER_FILTERS].find((f) => f.name === 'eslint')!
const run = (stdout: string, exit = 1, stderr = ''): string => eslintFilter.apply(stdout, stderr, exit, ['eslint', '.']).text
const BS = String.fromCharCode(92)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ESLintFilter keeps output that is not a lint report', () => {
  // HAND-DERIVED: the tsc line shape `file(line,col): error TSnnnn: text` with an indented continuation, as tsc prints it; the stylish stanza shape is the eslint stylish formatter's.
  it('keeps type errors printed before a stylish report', () => {
    const out = ["src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.", "  Type 'string' is not assignable to type 'number'.", '', '/proj/src/b.js', "  1:7  error  'v' is assigned a value but never used  no-unused-vars", '', '✖ 1 problem (1 error, 0 warnings)'].join('\n')
    const text = run(out)
    expect(text).toContain("src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.")
    expect(text).toContain("  Type 'string' is not assignable to type 'number'.")
    expect(text).toContain('/proj/src/b.js')
    expect(text).toContain('no-unused-vars')
    expect(text).toContain('1 problem (1 error, 0 warnings)')
  })

  it('keeps a Windows-path line and the lines under it when no issue follows', () => {
    const header = `C:${BS}proj${BS}eslint.config.js:3`
    const out = [header, 'export default [', '^^^^^^', "SyntaxError: Unexpected token 'export'"].join('\n')
    const text = run(out, 2)
    expect(text).toContain(header)
    expect(text).toContain("SyntaxError: Unexpected token 'export'")
  })

  // HAND-DERIVED: node prints `path:line`, the source line, a caret line, then the error and `    at` frames for an uncaught error.
  it('keeps a stack trace that starts with a file path', () => {
    const out = ['/proj/node_modules/eslint/lib/cli.js:310', '    throw new Error("boom")', '    ^', '', 'Error: boom', '    at run (/proj/node_modules/eslint/lib/cli.js:310:11)', '    at main (/proj/bin/eslint.js:5:1)'].join('\n')
    const text = run(out, 2)
    expect(text).toContain('/proj/node_modules/eslint/lib/cli.js:310')
    expect(text).toContain('Error: boom')
    expect(text).toContain('    at main (/proj/bin/eslint.js:5:1)')
  })

  it('still reads a plain stylish report', () => {
    const text = run(['/proj/src/b.js', "  1:7  error  'v' is assigned a value but never used  no-unused-vars", '', '✖ 1 problem (1 error, 0 warnings)'].join('\n'))
    expect(text).toContain('no-unused-vars')
  })
})

describe('ESLintFilter reads an -f json report behind a script runner banner', () => {
  const report = (n: number): string => JSON.stringify([{ filePath: '/proj/src/a.js', messages: [{ ruleId: 'no-unused-vars', severity: 2, message: `'v${n}' is assigned a value but never used.`, line: n, column: 7 }] }])

  it('rewrites the captured banner and report, keeping the banner lines', () => {
    const stdout = CAPTURE_ESLINT_JSON_AFTER_NPM_BANNER.replace(/^\n/, '')
    const text = eslintFilter.apply(stdout, '', 1, ['npm', 'run', 'lint']).text
    expect(text).toContain('> proj@1.0.0 lint')
    expect(text).toContain("1:7  error  'v0' is assigned a value but never used.  no-unused-vars")
    expect(text).toContain('2:7  warning  Expected')
    expect(text).toContain('2 problems (1 error, 1 warning)')
    expect(text).not.toContain('"filePath"')
  })

  it('keeps lines after the report', () => {
    const text = eslintFilter.apply(`> lint\n${report(1)}\nnpm notice done`, '', 1, ['eslint', '-f', 'json']).text
    expect(text).toContain('> lint')
    expect(text).toContain('npm notice done')
    expect(text).toContain('1 problem (1 error, 0 warnings)')
  })

  it('reads a report that is the whole output', () => {
    const text = eslintFilter.apply(report(4), '', 1, ['eslint', '-f', 'json']).text
    expect(text).toContain('4:7')
    expect(text).toContain('1 problem (1 error, 0 warnings)')
  })

  it('keeps a banner and a bracket line that is no report', () => {
    const stdout = ['> lint', '[dotenv] injected 3 variables', '[1,2,3]', '[{"filePath":1}]', 'plain trailing line'].join('\n')
    const text = eslintFilter.apply(stdout, '', 0, ['eslint', '-f', 'json']).text
    for (const line of stdout.split('\n')) expect(text).toContain(line)
  })

  it('finds the report after banner lines that themselves begin with a bracket', () => {
    const text = eslintFilter.apply(`[dotenv] injected 3 variables\n[1,2,3]\n${report(9)}`, '', 1, ['eslint', '-f', 'json']).text
    expect(text).toContain('[dotenv] injected 3 variables')
    expect(text).toContain('9:7')
    expect(text).not.toContain('"filePath"')
  })

  it('tries a bounded number of bracket lines, so the search stays linear in the output length', () => {
    const many = Array.from({ length: 5000 }, () => '[1,2]')
    const parse = vi.spyOn(JSON, 'parse')
    const text = eslintFilter.apply([...many, report(2)].join('\n'), '', 1, ['eslint', '-f', 'json']).text
    expect(text).toContain('[1,2]')
    expect(parse.mock.calls.length).toBeLessThanOrEqual(24)
  })
})
