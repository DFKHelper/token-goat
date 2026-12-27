// Git filters must not drop a failure, a commit or a logic change without saying so (w197 cases 1 to 3).

import { afterEach, describe, expect, it } from 'vitest'

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { GitCommitFilter, GitDiffFilter, GitLogFilter } from '../src/tool_filters/index.js'

function apply(
  filter: { apply: (a: string, b: string, c: number, d: string[]) => { text: string } },
  stdout: string,
  argv: string[],
  opts: { stderr?: string; exitCode?: number } = {},
): string {
  return filter.apply(stdout, opts.stderr ?? '', opts.exitCode ?? 0, argv).text
}

// PROVENANCE CAPTURE: `lefthook run pre-commit --force` (lefthook 2.2.2, NO_COLOR=1) in a scratch repo whose lefthook.yml has job `lint` (echo lint ok) and job `typecheck` (echo error TS2322 bad type && exit 1); rc=1. The trailing git line is not part of the capture.
const LEFTHOOK_REAL_REFUSED =
  '╭──────────────────────────────────────╮\n' +
  '│ 🥊 lefthook  v2.2.2   hook:  pre-commit │\n' +
  '╰──────────────────────────────────────╯\n' +
  'sync hooks: ✔️ (pre-commit)\n' +
  '┃  lint ❯ \n' +
  'lint ok\n' +
  '\n' +
  '┃  typecheck ❯ \n' +
  'error TS2322 bad type\n' +
  '\n' +
  'exit status 1\n' +
  '  ────────────────────────────────────\n' +
  'summary: (done in 0.07 seconds)\n' +
  '✓ lint (0.03 seconds)\n' +
  '✗ typecheck (0.04 seconds)'

// PROVENANCE FORMAT-DERIVED: evilmartians/lefthook v1.13.6 internal/log/log.go prints the boxing-glove emoji for a failed job, with no cross mark; not re-captured on this machine.
const LEFTHOOK_GLOVE_REFUSED =
  '╭─────────────────────╮\n' +
  '│ 🥊 lefthook  v1.13.6  hook:  pre-commit │\n' +
  '╰─────────────────────╯\n' +
  '┃  lint ❯\n' +
  'lint ok\n' +
  '┃  typecheck ❯\n' +
  'error TS2322 bad type\n' +
  '  ────────────────────────────────────\n' +
  'summary: (done in 0.07 seconds)\n' +
  '✔️ lint (0.03 seconds)\n' +
  '🥊 typecheck (0.04 seconds)'

describe('git commit refused by one lefthook job (case 1)', () => {
  const argv = ['git', 'commit', '-m', 'x']

  it('keeps the failed job and its error from a real refused run', () => {
    const out = apply(new GitCommitFilter(), LEFTHOOK_REAL_REFUSED, argv, { exitCode: 1 })
    expect(out).toContain('typecheck')
    expect(out).toContain('error TS2322 bad type')
  })

  it('keeps the failed job when the producer marks it with the glove, not a cross', () => {
    const out = apply(new GitCommitFilter(), LEFTHOOK_GLOVE_REFUSED, argv, { exitCode: 1 })
    expect(out).toContain('typecheck')
    expect(out).toContain('error TS2322 bad type')
  })

  it('still folds a passing run to one line', () => {
    const out = apply(new GitCommitFilter(), LEFTHOOK_GLOVE_REFUSED, argv, { exitCode: 0 })
    expect(out.split('\n').filter((l) => l.trim())).toHaveLength(1)
  })
})

describe('git log one-line mode (case 2)', () => {
  // PROVENANCE HAND-DERIVED: shapes of `git log --format=%h|%an|%s` and `git log --oneline --left-right A...B` (git-log(1): --left-right prefixes each commit with < or >).
  it('keeps custom-format lines that do not start with a hash and a space', () => {
    const stdout = 'abc1234|Ann|fix the thing\ndef5678|Bob|add a test\n'
    const out = apply(new GitLogFilter(), stdout, ['git', 'log', '--format=%h|%an|%s', '-30'])
    expect(out).toContain('abc1234|Ann|fix the thing')
    expect(out).toContain('def5678|Bob|add a test')
  })

  it('keeps --left-right commits', () => {
    const stdout = '<abc1234 fix the thing\n>def5678 add a test\n'
    const out = apply(new GitLogFilter(), stdout, ['git', 'log', '--oneline', '--left-right', 'A...B'])
    expect(out).toContain('abc1234 fix the thing')
    expect(out).toContain('def5678 add a test')
  })
})

describe('git diff hunk cap (case 3)', () => {
  afterEach(() => invalidateConfigCache())

  const ctx = (n: number) => Array.from({ length: n }, (_, i) => ` context ${i}`)
  // PROVENANCE HAND-DERIVED: unified diff, one hunk with a one-line logic change among context, one with a re-indented line only.
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,12 +1,12 @@',
    ...ctx(6),
    '-  if (count > 1) {',
    '+  if (count >= 1) {',
    ...ctx(6),
    '@@ -40,3 +40,3 @@',
    '-  return value',
    '+      return value',
    ' tail',
    '@@ -80,3 +80,3 @@',
    '-    other()',
    '+  other()',
    ' tail',
  ].join('\n')

  function withCap(n: number): void {
    const cfg = defaultConfig()
    cfg.bash_diff.max_hunks_per_file = n
    saveConfig(cfg)
  }

  it('keeps a one-line logic change over denser whitespace-only hunks', () => {
    withCap(1)
    const out = apply(new GitDiffFilter(), diff, ['git', 'diff'])
    expect(out).toContain('count >= 1')
  })

  it('calls a dropped hunk whitespace only when it is', () => {
    withCap(1)
    const logicTwice = diff.replace('-  return value\n+      return value', '-  return a\n+  return b')
    const out = apply(new GitDiffFilter(), logicTwice, ['git', 'diff'])
    expect(out).toMatch(/more hunk/)
    expect(out).not.toContain('likely whitespace')
  })

  // PROVENANCE HAND-DERIVED: one hunk moves `moveMe()` below its neighbour (same text, new order); the other re-indents two lines.
  const moved = [
    'diff --git a/m.ts b/m.ts',
    '--- a/m.ts',
    '+++ b/m.ts',
    '@@ -1,12 +1,12 @@',
    ...ctx(5),
    '-moveMe()',
    ' neighbour()',
    '+moveMe()',
    ...ctx(5),
    '@@ -40,4 +40,4 @@',
    '-  a()',
    '-  b()',
    '+      a()',
    '+      b()',
    ' tail',
  ].join('\n')

  it('does not call a hunk that only moves a line whitespace only', () => {
    withCap(1)
    const out = apply(new GitDiffFilter(), moved, ['git', 'diff'])
    expect(out).toContain('-moveMe()')
    expect(out).toContain('+moveMe()')
    expect(out).not.toContain('whitespace/EOL-only change, collapsed')
  })
})
