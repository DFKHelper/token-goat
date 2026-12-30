// PIP: CAPTURE of `python -m pip install --isolated --no-index <8 names>` (pip 26.2.2, python 3.14, windows, piped): the satisfied lines and the two ERROR lines are literal, only the site-packages folder is the interpreter's own. Pip aborts at the unresolvable name, so the lines after it are not printed.
export const CAPTURE_PIP_SATISFIED_THEN_ERROR = [
  'Requirement already satisfied: anyio in C:\\Python314\\Lib\\site-packages (4.16.0)',
  'Requirement already satisfied: certifi in C:\\Python314\\Lib\\site-packages (2026.10.23)',
  'Requirement already satisfied: cffi in C:\\Python314\\Lib\\site-packages (2.1.1)',
  'Requirement already satisfied: colorama in C:\\Python314\\Lib\\site-packages (0.4.6)',
  'ERROR: Could not find a version that satisfies the requirement nonexistent-pkg-w366 (from versions: none)',
  'ERROR: No matching distribution found for nonexistent-pkg-w366',
].join('\n')

// PIP: CAPTURE, the same command with only names that are installed (pip 26.2.2): each prints one line and the run ends with no summary line of its own.
export const CAPTURE_PIP_ALL_SATISFIED = [
  'Requirement already satisfied: pip in C:\\Python314\\Lib\\site-packages (26.2.2)',
  'Requirement already satisfied: packaging in C:\\Python314\\Lib\\site-packages (26.3)',
  'Requirement already satisfied: anyio in C:\\Python314\\Lib\\site-packages (4.16.0)',
  'Requirement already satisfied: certifi in C:\\Python314\\Lib\\site-packages (2026.10.23)',
  'Requirement already satisfied: cffi in C:\\Python314\\Lib\\site-packages (2.1.1)',
  'Requirement already satisfied: colorama in C:\\Python314\\Lib\\site-packages (0.4.6)',
].join('\n')

// BUN: FORMAT-DERIVED from oven-sh/bun src/runtime/cli/test_command.rs, fmt_status_text_line (the uncoloured branch prints `(pass)`, `(fail)`, `(skip)`) and the summary block (` N pass`, ` N fail`, `Ran N tests across N file.`). The failing block and the summary shape are a CAPTURE of `bun test` 1.4.4 (windows, piped) over 40 tests with test 20 failing; bun 1.4.4 prints only failures when piped, so the `(pass) name [time]` lines come from the source above.
export function bunTestRun(passing: number, failAt: number | null): string {
  const out = ['bun test v1.4.4 (38afee6c8)', '', 'mid.test.ts:']
  for (let i = 1; i <= passing; i++) {
    if (i === failAt) {
      out.push(
        "1 | import { test, expect } from 'bun:test'",
        '2 | ',
        '3 | for (let i = 1; i <= 40; i++) {',
        "4 |   test('case ' + i, () => {",
        '5 |     if (i === 20) expect(2 + 2).toBe(5)',
        '                                    ^',
        'error: expect(received).toBe(expected)',
        '',
        'Expected: 5',
        'Received: 4',
        '',
        '      at <anonymous> (C:\\proj\\mid.test.ts:5:33)',
        `(fail) case ${i} [0.22ms]`,
      )
    } else {
      out.push(`(pass) case ${i} [0.${i}ms]`)
    }
  }
  const failed = failAt === null ? 0 : 1
  out.push('', ` ${passing - failed} pass`, ` ${failed} fail`, ` ${passing} expect() calls`, `Ran ${passing} tests across 1 file. [35.00ms]`)
  return out.join('\n')
}

// DENO: FORMAT-DERIVED from denoland/deno cli/tools/test/reporters/pretty.rs (the result line is `<name> ... ok (<elapsed>)` or `... FAILED (<elapsed>)`) and reporters/common.rs (the verdict line is `ok | N passed | N failed (<elapsed>)`, `FAILED | ...` on a failure). No deno binary was at hand to capture one.
export function denoTestRun(passing: number, failAt: number | null): string {
  const out = [`running ${passing} tests from ./mid_test.ts`]
  for (let i = 1; i <= passing; i++) {
    out.push(i === failAt ? `case ${i} ... FAILED (2ms)` : `case ${i} ... ok (${i}ms)`)
  }
  const failed = failAt === null ? 0 : 1
  if (failed) {
    out.push('', ' ERRORS ', '', `case ${failAt} => ./mid_test.ts:5:6`, 'error: AssertionError: Values are not equal.', '    at assertEquals (https://jsr.io/@std/assert/1.0.0/equals.ts:46:9)', '', ' FAILURES ', '', `case ${failAt} => ./mid_test.ts:5:6`, '')
  }
  out.push(`${failed ? 'FAILED' : 'ok'} | ${passing - failed} passed | ${failed} failed (45ms)`)
  return out.join('\n')
}
