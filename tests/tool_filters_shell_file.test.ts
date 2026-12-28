/** Tests for the shell/file-tool filter family (Batch J). Covers: GrepFilter, RgFilter, LsFilter, EzaFilter, TreeFilter, FdFilter, WcFilter, BatFilter, DeltaFilter, FzfFilter, LazyGitFilter, JqFilter, YqFilter, CurlFilter, RsyncFilter, DiffFilter, FfmpegFilter, BinaryInspectFilter, FileTypeFilter, PsFilter. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { configPath } from '../src/constants.js'
import {
  GrepFilter,
  RgFilter,
  LsFilter,
  EzaFilter,
  TreeFilter,
  FdFilter,
  WcFilter,
  BatFilter,
  DeltaFilter,
  FzfFilter,
  LazyGitFilter,
  JqFilter,
  YqFilter,
  CurlFilter,
  RsyncFilter,
  DiffFilter,
  FfmpegFilter,
  BinaryInspectFilter,
  FileTypeFilter,
  PsFilter,
  SHELL_FILE_FILTERS,
} from '../src/tool_filters/shell_file.js'
import { selectFilter, compressOutput } from '../src/tool_filters/dispatch.js'
import { combineStreams } from '../src/tool_filters/helpers.js'
import { CAPTURE_DIFF_RU_9_FILES, CAPTURE_DIFF_R_NORMAL } from './fixtures/diff_ru_real_captures.js'

// --------------------------------------------------------------------------- Helpers ---------------------------------------------------------------------------

function compress(
  filter: { compress: (a: string, b: string, c: number, d: string[]) => string },
  stdout: string,
  argv: string[],
  { stderr = '', exitCode = 0 } = {},
): string {
  return filter.compress(stdout, stderr, exitCode, argv)
}

// Note: combineOutput in the base class always strips trailing whitespace (`.replace(/\s+$/, '')`), so filter output never ends with `\n`. All passthrough expectations use `.trimEnd()` on the input to match.

// --------------------------------------------------------------------------- GrepFilter ---------------------------------------------------------------------------

describe('GrepFilter dispatch', () => {
  const f = new GrepFilter()

  it('matches grep', () => expect(f.matches(['grep', '-r', 'foo', '.'])).toBe(true))
  it('matches egrep', () => expect(f.matches(['egrep', 'foo'])).toBe(true))
  it('matches fgrep', () => expect(f.matches(['fgrep', 'foo'])).toBe(true))
  it('matches git grep', () => expect(f.matches(['git', 'grep', 'foo'])).toBe(true))
  it('does not match git log', () => expect(f.matches(['git', 'log', '--oneline'])).toBe(false))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('GrepFilter keeps the first hits of a long search', () => {
  const f = new GrepFilter()
  const argv = ['grep', '-rn', 'TODO', 'src']
  // HAND-DERIVED: 45 hits over three files, each line `path:line:text` as grep -rn prints it; the numbers are the line each hit would sit on.
  const hits = Array.from({ length: 45 }, (_, i) => `src/mod${i % 3}.ts:${i + 1}:  // TODO item ${i + 1}: tighten the check`)

  it('keeps the counts and the first 20 match lines, and names the stored copy', () => {
    const out = compress(f, hits.join('\n'), argv)
    expect(out).toContain('grep: 45 matches across 3 file')
    // must not drop: the first and the twentieth hit, whole
    expect(out, 'first hit dropped').toContain('src/mod0.ts:1:  // TODO item 1: tighten the check')
    expect(out, 'twentieth hit dropped').toContain('src/mod1.ts:20:  // TODO item 20: tighten the check')
    expect(out, 'a hit past the first 20 leaked').not.toContain('TODO item 21:')
    expect(out).toMatch(/first 20 of 45 match lines/)
    expect(out).toMatch(/full (output|copy)/)
  })

  it('cuts a very long hit to a sane width, around the match', () => {
    const wide = hits.map((l, i) => (i === 0 ? `src/mod0.ts:1:${'x'.repeat(3000)} TODO ${'y'.repeat(3000)}` : l))
    const out = compress(f, wide.join('\n'), argv)
    expect(out).toContain('TODO item 2:')
    expect(out.split('\n').every((l) => l.length < 1000), 'a hit kept its full width').toBe(true)
  })

  it('is never longer than the original', () => {
    const tiny = Array.from({ length: 31 }, (_, i) => `a.ts:${i + 1}:x`)
    const original = tiny.join('\n')
    expect(compress(f, original, ['grep', 'x', 'a.ts']).length).toBeLessThanOrEqual(original.length)
    expect(compress(f, hits.join('\n'), argv).length).toBeLessThanOrEqual(hits.join('\n').length)
  })
})

describe('GrepFilter compression', () => {
  const f = new GrepFilter()
  const argv = ['grep', '-r', 'TODO', '.']

  it('passes through when below threshold', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `src/file.ts:${i + 1}:  // TODO: fix this`)
    const out = lines.join('\n')
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  // CAPTURE: the shapes below are real output from `rg -l "export" src/` and `rg -c "export" src/` run in this repo on 2026-09-22, abbreviated in row count but not in form. The defect they pin was found the same way -- through the live Bash hook, which reported `grep: 385 matches across 1 file(s)` / `  src/: 385 match(es)` for the first and a column of fabricated `1 match(es)` for the second.
  it('releases a files-with-matches search whole, because every line is the answer and none of them is a match line (regression: the summarizer read each bare path as a match on the text before its first colon, so a multi-root search lost all 385 filenames to "unattributed" and a single-root search attributed every one of them to the search root, which is a directory and not a file at all)', () => {
    const paths = Array.from({ length: 40 }, (_, i) => `src/file_${i}.ts`)
    const out = paths.join('\n')
    for (const argv of [
      ['rg', '-l', 'export', 'src/'],
      ['rg', '--files-with-matches', 'export', 'src/'],
      ['grep', '-rl', 'export', 'src/'], // clustered short flag: the ordinary spelling
      // CAPTURE: the two sibling spellings, missed when `-l` was fixed and failing the same way. Run against the shipped 2.9.26 binary in this repo on 2026-09-23, `rg --files-without-match zzzznomatch src` printed `grep: 394 matches across 1 file(s)` / `  C:/Projects/token-goat/src: 394 match(es)`, and `rg --files src` printed `grep: 394 matches across 0 file(s)` / `  (unattributed lines: 394)`. Both lost all 394 paths.
      ['rg', '--files-without-match', 'zzz', 'src/'],
      ['rg', '--files', 'src/'],
      ['grep', '-rL', 'export', 'src/'], // grep's short spelling of the inverse listing, clustered
    ]) {
      const got = compress(f, out, argv)
      expect(got, argv.join(' ')).toBe(out.trimEnd())
      expect(got, argv.join(' ')).not.toMatch(/matches? across/)
    }
  })

  // HAND-DERIVED: match lines whose text holds a colon after a dotted word (`Release v1.2: shipped`) have the `name.ext:` shape of a file prefix; a sentence is not a file name.
  const sentences = (n: number): string[] => Array.from({ length: n }, (_, i) => `Release v1.${i}: shipped to the users`)

  it('counts no files from the text when the search names one file', () => {
    const out = compress(f, sentences(40).join('\n'), ['grep', 'Release', 'notes.txt'])
    expect(out).toContain('grep: 40 matches across 1 file')
    expect(out).toContain('  notes.txt: 40 matches')
    // The first hits are now kept as text, so the check is that no file ROW is made of a sentence, not that the text is absent.
    expect(out.split('\n').filter((l) => /^ {2}\S.*: \d+ match/.test(l))).toEqual(['  notes.txt: 40 matches'])
    expect(out).not.toContain('unattributed')
  })

  it('counts only paths among the operands from several, and sets the sentences aside', () => {
    const real = [...Array.from({ length: 20 }, (_, i) => `a.txt:${i + 1}:Release ok`), ...Array.from({ length: 5 }, (_, i) => `b.txt:${i + 1}:Release ok`)]
    const out = compress(f, [...real, ...sentences(15)].join('\n'), ['grep', '-n', 'Release', 'a.txt', 'b.txt'])
    expect(out).toContain('across 2 files')
    expect(out).toContain('  a.txt: 20 matches')
    expect(out).toContain('  b.txt: 5 matches')
    expect(out).toContain('(unattributed lines: 15)')
    expect(out).not.toContain('v1.')
  })

  it('counts only paths below a folder operand', () => {
    const real = [...Array.from({ length: 25 }, (_, i) => `src/a.ts:${i + 1}:Release ok`), ...Array.from({ length: 4 }, (_, i) => `src/sub/b.ts:${i + 1}:Release ok`)]
    const out = compress(f, [...real, ...sentences(10)].join('\n'), ['grep', '-rn', 'Release', 'src'])
    expect(out).toContain('across 2 files')
    expect(out).toContain('  src/a.ts: 25 matches')
    expect(out).toContain('  src/sub/b.ts: 4 matches')
    expect(out).toContain('(unattributed lines: 10)')
  })

  // HAND-DERIVED from the lane brief's flag spelling: `--json=<value>` is read as `--json`; no captured rg run.
  it('releases a --json=<value> search whole, as it does --json (the prefixed spelling fell to the summarizer)', () => {
    const out = Array.from({ length: 40 }, (_, i) =>
      `{"type":"match","data":{"path":{"text":"big.ts"},"line_number":${i + 1}}}`).join('\n')
    for (const filter of [f, new RgFilter()]) {
      expect(compress(filter, out, ['rg', '--json=true', '-n', 'padding', 'big.ts']), filter.constructor.name)
        .toBe(out.trimEnd())
    }
  })

  // HAND-DERIVED: `sg` is setgroups(1) (`sg group -c cmd`), a group runner handled in unbounded_walk_tools.ts.
  it('does not claim sg, which runs a command under a group rather than searching', () => {
    expect(f.matches(['sg', 'docker', '-c', 'find /'])).toBe(false)
  })

  // CAPTURE: the NDJSON below is real `rg --json -n padding big.ts` output, run through the shipped 2.9.25 binary on 2026-09-23 in a scratch repo outside %TEMP% (a temp path suppresses the hook). Before the fix that invocation printed exactly `grep: 403 matches across 0 file(s)` / `  (unattributed lines: 403)` and nothing else: a 100% loss reported as `[token-goat: grep filter -100%]`. `--vimgrep` and `-o` were run the same way and both attributed correctly (`grep: 1600 matches across 1 file(s)` / `  big.ts: 1600 match(es)`), so neither is listed as a structured mode here.
  it('releases a --json search whole, because its lines are events rather than match lines (regression: a JSON line\'s first colon sits inside `{"type"`, which holds no dot or slash, so every line fell to the unattributed bucket and a single-file search was summarised as "0 file(s)" with the count of NDJSON events standing in for a match count)', () => {
    const events = [
      '{"type":"begin","data":{"path":{"text":"big.ts"}}}',
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `{"type":"match","data":{"path":{"text":"big.ts"},"lines":{"text":"const v${i} = ${i}; // padding\\n"},"line_number":${i + 1},"submatches":[{"match":{"text":"padding"},"start":6,"end":13}]}}`,
      ),
      '{"type":"end","data":{"path":{"text":"big.ts"},"stats":{"matches":40}}}',
    ]
    const out = events.join('\n')
    for (const filter of [f, new RgFilter()]) {
      const got = compress(filter, out, ['rg', '--json', '-n', 'padding', 'big.ts'])
      expect(got, filter.constructor.name).toBe(out.trimEnd())
      // The two tells of the old behavior, asserted separately: the fabricated header, and the loss of the payload the caller asked for by name.
      expect(got, filter.constructor.name).not.toMatch(/matches? across \d+ files?/)
      expect(got, filter.constructor.name).toContain('"line_number":40')
    }
  })

  // A guard on the fix above rather than on the bug: the pass-through must be the named mode only. An earlier attempt bailed whenever nothing was attributable, which also caught `grep -h` -- 14 occurrences against `rg --json`'s 1 across 10,420 grep-family events in the local ledger -- and there the summary is accurate, since every line really is a match and "0 file(s)" is just the suppressed filenames the caller asked for.
  it('still summarises a filename-suppressed search, whose lines are real matches even though none can be attributed', () => {
    const out = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i}; // padding`).join('\n')
    const got = compress(f, out, ['grep', '-h', 'padding', 'a.ts', 'b.ts'])
    expect(got).toContain('40 matches')
    expect(got).toContain('unattributed lines: 40')
  })

  it('releases a count-only search whole, keeping each file\'s real count (regression: every `path:6` line was counted as one match for `path`, so every count printed as 1, the header total was the file count rather than the match count, and the 20-file cap then ranked on a number the filter had invented)', () => {
    const rows = Array.from({ length: 40 }, (_, i) => `src/file_${i}.ts:${i + 2}`)
    const out = rows.join('\n')
    for (const argv of [
      ['rg', '-c', 'export', 'src/'],
      ['rg', '--count', 'export', 'src/'],
      ['grep', '-rc', 'export', 'src/'],
      // CAPTURE: rg's independently-spelled per-file match total, which the `--count` token test does not see. Against the shipped 2.9.26 binary in this repo on 2026-09-23, `rg --count-matches function src` printed `grep: 372 matches across 372 file(s)` with every file listed as `1 match(es)`; summing the real output with `awk -F: '{sum+=$NF}'` gives 4466.
      ['rg', '--count-matches', 'export', 'src/'],
    ]) {
      const got = compress(f, out, argv)
      expect(got, argv.join(' ')).toBe(out.trimEnd())
      // The distinguishing detail: a real count survives, where the summarizer would have printed 1.
      expect(got, argv.join(' ')).toContain('src/file_39.ts:41')
    }
  })

  // A guard on the fix above rather than on the bug, and the reason the inverse listing's short spelling is grep's alone. FORMAT-DERIVED: `rg --help` prints `-L, --follow` where `grep --help` prints `-L, --files-without-match`, so one shared rule could only ever be right for one of them. Matching `-L` for rg would release an ordinary symlink-following search whole and silently suppress the compression it exists to do.
  it('still summarises an rg -L search, because rg reads -L as --follow rather than as a file listing', () => {
    const out = Array.from({ length: 40 }, (_, i) => `src/file_${i}.ts:${i + 1}:export const v${i} = ${i}`).join('\n')
    const got = compress(f, out, ['rg', '-L', 'export', 'src/'])
    expect(got).not.toBe(out.trimEnd())
    expect(got).toContain('40 matches')
  })

  // HAND-DERIVED: the flag spellings are read off `rg --help`'s own synopsis (`-t, --type <TYPE>`, `-T, --type-not <TYPE>`, `-e, --regexp <PATTERN>`) and the expectation follows from what those flags mean, not from this filter's matcher. Every type name here contains the letter the cluster scan was looking for -- `css`, `html`, `c`, `clojure`, `log` -- which is what made an ordinary `rg -tcss` read as `--count` and ship 600 raw match lines where a summary was due.
  it('reads a glued flag value as a value, not as more clustered flags', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `src/file_${i}.ts:1: match`)
    for (const argv of [
      ['rg', '-tcss', 'export', 'src/'],
      ['rg', '-thtml', 'export', 'src/'],
      ['rg', '-tc', 'export', 'src/'],
      ['rg', '-Tclojure', 'export', 'src/'],
      ['grep', '-eclass', 'src/'],
    ]) {
      expect(compress(f, lines.join('\n'), argv), argv.join(' ')).toContain('matches across')
    }
  })

  // CAPTURE: `grep -Tc x FILE` was run on this machine (GNU grep, 2026-09-22) and printed `1`, and `grep --help` lists `-T, --initial-tab` with no value placeholder where `-e/-f/-m/-d/-D/-A/-B/-C` all carry one. FORMAT-DERIVED for the rg rows, from `rg --help`'s own synopsis (`-r, --replace <REPLACEMENT_TEXT>`, `-d, --max-depth <NUM>`). The two tools disagree on these letters, so one shared glued-value set had to be wrong for one of them: it broke the cluster scan at grep's boolean `-T` and never reached the `c`/`l` after it, and it read rg's `-rlfoo` replacement text as a clustered `-l`.
  it('reads a glued flag value per tool, since grep and rg disagree on which letters take one', () => {
    const countRows = Array.from({ length: 40 }, (_, i) => `src/file_${i}.ts:${i + 2}`).join('\n')
    const paths = Array.from({ length: 40 }, (_, i) => `src/file_${i}.ts`).join('\n')
    // grep's -T is boolean, so the letter after it is still a flag.
    expect(compress(f, countRows, ['grep', '-Tc', 'export', 'src/'])).toBe(countRows.trimEnd())
    expect(compress(f, countRows, ['grep', '-Tc', 'export', 'src/'])).toContain('src/file_39.ts:41')
    expect(compress(f, paths, ['grep', '-Tl', 'export', 'src/'])).toBe(paths.trimEnd())
  })

  it('still summarises when only an uppercase -C is present, since that is context and not count', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `src/file_${i}.ts:1: match`)
    const out = compress(f, lines.join('\n'), ['grep', '-C', '2', 'TODO', '.'])
    expect(out).toContain('matches across')
  })

  it('summarises large grep output with file grouping', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `src/file_${i}.ts:1: match`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })

  it('elides the tail of a many-file result with a narrowing hint that actually applies to file count, not context flags', () => {
    // Regression: this hint used to read "use --context or -C flags to narrow" -- -C/--context controls how many surrounding lines are printed per match, which has nothing to do with the number of distinct files listed here, so the advice never actually helped a user facing this exact elision.
    const lines = Array.from({ length: 50 }, (_, i) => `src/file_${i}.ts:1: match`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out).toContain('more files elided; use a more specific pattern or --include=<glob> to narrow')
    expect(out).not.toContain('-C flags')
  })

  it('attributes matches on a Windows absolute path to its file instead of "unattributed" (regression: line.indexOf(\':\') picked up the drive-letter colon in "C:\\foo\\bar.py:12:text", leaving candidate as just "C")', () => {
    const lines = Array.from({ length: 35 }, (_, i) => `C:\\Users\\foo\\bar.py:${i + 1}: match`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out).toContain('C:\\Users\\foo\\bar.py: 35 matches')
    expect(out).not.toContain('unattributed')
  })

  it('attributes bare "N:text" lines to the single named file instead of "unattributed" (regression: grep only prefixes a filename across multiple files, so a single-file search left every line unattributable)', () => {
    // CAPTURE: shape of `grep -n alpha b1.txt` on a single-file target -- GNU grep omits the filename prefix entirely.
    const singleFileArgv = ['grep', '-n', 'alpha', 'b1.txt']
    const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}:alpha match`)
    const out = compress(f, lines.join('\n'), singleFileArgv)
    expect(out).toContain('b1.txt: 40 matches')
    expect(out).not.toContain('unattributed')
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- Over-long line clipping on the grep/rg pass-through branch. Under _GREP_COMPRESS_THRESHOLD the filter returned the raw output verbatim with no per-line cap of any kind, and apply()'s line/byte caps only look at whole-output size -- so a twelve-line result carrying one 5,000-char hit inside a minified bundle shipped that line whole. ---------------------------------------------------------------------------

// CAPTURE: `grep -rn "written against invented output shipped broken" src/tool_filters/` run with GNU grep 3.0 in this repo on 2026-09-01. One 1,254-char line; the matched text starts at offset 1,206, i.e. past any 1,000-char head window.
const GREP_LONG_CAPTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'tool_output', 'grep-3.0-long-line.txt'),
  'utf-8',
)
// CAPTURE: `grep -rn "resolveMinNetSavingsBytes" src/tool_filters/` run with GNU grep 3.0 in this repo on 2026-09-01. Four lines, longest 132 chars.
const GREP_SHORT_CAPTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'tool_output', 'grep-3.0-short-lines.txt'),
  'utf-8',
)
const LATE_PATTERN = 'written against invented output shipped broken'
const EARLY_PATTERN = 'Legacy-only by decision'

// HAND-DERIVED: `path:line:text` shapes with a Windows drive prefix, as named in the brief; the drive colon is the shape under test
describe('GrepFilter Windows drive paths', () => {
  const f = new GrepFilter()
  const many = (prefix: string, sep: string, n = 40): string =>
    Array.from({ length: n }, (_, i) => `${prefix}${sep}file_${i}.ts:3:  // TODO later`).join('\n')

  it('books each file of a back-slash drive path, not the folder', () => {
    const out = compress(f, many('C:\\proj\\src', '\\'), ['grep', '-rn', 'TODO', 'C:\\proj\\src'])
    expect(out).toContain('across 40 files')
    expect(out).toContain('C:\\proj\\src\\file_7.ts: 1 match')
    expect(out).not.toContain('(unattributed')
  })

  it('books each file of a forward-slash drive path, not the folder', () => {
    const out = compress(f, many('C:/proj/src', '/'), ['grep', '-rn', 'TODO', 'C:/proj/src'])
    expect(out).toContain('across 40 files')
    expect(out).toContain('C:/proj/src/file_7.ts: 1 match')
  })

  it('still books every bare line to a drive path that is one file', () => {
    const out = compress(f, Array.from({ length: 40 }, (_, i) => `${i + 1}:  // TODO later`).join('\n'), ['grep', '-n', 'TODO', 'C:/proj/a.ts'])
    expect(out).toContain('across 1 file')
    expect(out).toContain('C:/proj/a.ts: 40 matches')
  })

  it('still books each file of a relative path', () => {
    const out = compress(f, many('src', '/'), ['grep', '-rn', 'TODO', 'src'])
    expect(out).toContain('across 40 files')
    expect(out).toContain('src/file_7.ts: 1 match')
  })
})

describe('GrepFilter git grep and error lines', () => {
  const f = new GrepFilter()
  // CAPTURE: `git grep -C2 TODO` in a scratch repo with a.txt and b.txt, this session (2026-12-24). The block repeats those shapes past the summary threshold.
  const gitContextBlock = ['a.txt:alpha TODO', '--', 'b.txt-x', 'b.txt-y', 'b.txt:TODO in b']
  const gitContext = Array.from({ length: 8 }, () => gitContextBlock).flat().join('\n')

  it('claims git grep when git options come before the grep subcommand', () => {
    expect(f.matches(['git', '-C', 'dir', 'grep', 'TODO'])).toBe(true)
    expect(f.matches(['git', '-C', 'dir', 'status'])).toBe(false)
    expect(selectFilter(['git', '-C', 'dir', 'grep', 'TODO'])).toBeInstanceOf(GrepFilter)
  })

  it('never attributes git grep context lines to a file named after the pattern', () => {
    // regression: the subcommand was read as the pattern, and TODO as the one file searched, so each `b.txt-x` context line counted as a match in a file called TODO
    const got = compress(f, gitContext, ['git', 'grep', '-C2', 'TODO'])
    expect(got).not.toMatch(/^\s+TODO: /m)
    expect(got).toMatch(/^\s+b\.txt: 8 matches/m)
  })

  it('attributes the bare lines of git grep -h to the one file it names', () => {
    // CAPTURE: `git grep -h TODO b.txt` in a scratch repo, this session (2026-12-24), printed `TODO in b`. HAND-DERIVED: the 40 lines below repeat that shape past the summary threshold.
    const bare = Array.from({ length: 40 }, (_, i) => `TODO in b ${i}`).join('\n')
    for (const argv of [
      ['git', '-C', 'dir', 'grep', '-h', 'TODO', 'b.txt'],
      ['git', 'grep', '-h', 'TODO', 'b.txt'],
      ['git', 'grep', '-F', 'TODO', 'b.txt'],
    ]) {
      const got = compress(f, bare, argv)
      expect(got).toMatch(/^\s+b\.txt: 40 matches/m)
      expect(got).not.toContain('unattributed')
    }
  })

  it('keeps grep error lines verbatim and leaves them out of the match total', () => {
    // CAPTURE: GNU grep 3.0 on this host, this session. stderr: `grep: missing.txt: No such file or directory` and `grep: sub: Is a directory`; stdout: `Binary file bin.dat matches`.
    const matches = Array.from({ length: 35 }, (_, i) => `a.txt:${i + 1}:alpha TODO`)
    const stdout = [...matches, 'Binary file bin.dat matches'].join('\n')
    const stderr = 'grep: missing.txt: No such file or directory\ngrep: sub: Is a directory'
    const got = compress(f, stdout, ['grep', '-rn', 'TODO', '.'], { stderr })
    expect(got).toMatch(/grep: 35 matches across 1 file/)
    expect(got).toContain('grep: missing.txt: No such file or directory')
    expect(got).toContain('grep: sub: Is a directory')
    expect(got).toContain('Binary file bin.dat matches')
    expect(got).not.toContain('unattributed')
    expect(got).not.toMatch(/^\s+bin\.dat: /m)
  })

  it('keeps rg error and binary-match lines verbatim and leaves them out of the match total', () => {
    // CAPTURE: ripgrep 15.2.0 on this host, this session. stderr: `rg: missing.txt: IO error for operation on missing.txt: ... (os error 2)`; stdout: `binary file matches (found "\0" byte around offset 0)`.
    const matches = Array.from({ length: 35 }, (_, i) => `a.txt:${i + 1}:alpha TODO`)
    const stdout = [...matches, 'binary file matches (found "\\0" byte around offset 0)'].join('\n')
    const stderr = 'rg: missing.txt: IO error for operation on missing.txt: The system cannot find the file specified. (os error 2)'
    const got = compress(f, stdout, ['rg', '-n', 'TODO', '.'], { stderr })
    expect(got).toMatch(/grep: 35 matches across 1 file/)
    expect(got).toContain(stderr)
    expect(got).toContain('binary file matches (found "\\0" byte around offset 0)')
  })

  it('still counts a matched line whose text contains Permission denied', () => {
    const matches = Array.from({ length: 34 }, (_, i) => `notes.txt:${i + 1}:alpha TODO`)
    const stdout = [...matches, 'notes.txt:40:Permission denied is the error text in this note'].join('\n')
    const got = compress(f, stdout, ['grep', '-rn', 'TODO', '.'])
    expect(got).toMatch(/grep: 35 matches across 1 file/)
    expect(got).toMatch(/^\s+notes\.txt: 35 matches/m)
  })

  it('keeps attributing a plain grep single-file search to its file', () => {
    // HAND-DERIVED: `grep -n` on one file prints bare `N:text` lines with no filename prefix.
    const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}:TODO ${i}`)
    const got = compress(f, lines.join('\n'), ['grep', '-n', 'TODO', 'b.txt'])
    expect(got).toMatch(/^\s+b\.txt: 40 matches/m)
    expect(got).not.toContain('unattributed')
  })
})

describe('GrepFilter over-long line clipping', () => {
  const f = new GrepFilter()

  it('keeps a late match visible by centring the retained window on it', () => {
    const out = compress(f, GREP_LONG_CAPTURE, ['grep', '-rn', LATE_PATTERN, 'src/tool_filters/'])
    // Must-not-drop: the matched text itself. A clip that shortens the line but loses the match has spent the bytes and destroyed the answer.
    expect(out).toContain(LATE_PATTERN)
    // Must-not-drop: the path:lineno: field, without which the hit cannot be located.
    expect(out).toContain('src/tool_filters/linters.ts:1443:')
    expect(out).toContain('chars elided')
    expect(out.length).toBeLessThan(GREP_LONG_CAPTURE.trimEnd().length)
  })

  it('head-clips when the match already falls inside the retained window', () => {
    const raw = GREP_LONG_CAPTURE.trimEnd()
    const out = compress(f, GREP_LONG_CAPTURE, ['grep', '-rn', EARLY_PATTERN, 'src/tool_filters/'])
    expect(out).toContain(EARLY_PATTERN)
    expect(out).toBe(`${raw.slice(0, 1000)}  … [${raw.length - 1000} chars elided]`)
  })

  it('centres the clip on the hit of a case-folded search, found by ignoring case', () => {
    // Changed with the fix that keeps the hit of a long row in view: this once pinned the row whole, because -i left no position to centre on; the hit is now found case-insensitively.
    const out = compress(f, GREP_LONG_CAPTURE, ['grep', '-rni', LATE_PATTERN.toUpperCase(), 'src/tool_filters/'])
    expect(out).toContain(LATE_PATTERN)
    expect(out).toContain('chars elided')
    expect(out.length).toBeLessThan(GREP_LONG_CAPTURE.length)
  })

  it('leaves the line whole for a regex pattern it cannot cheaply re-evaluate', () => {
    const out = compress(f, GREP_LONG_CAPTURE, ['grep', '-rn', 'invented.*broken', 'src/tool_filters/'])
    expect(out).toBe(GREP_LONG_CAPTURE.trimEnd())
  })

  // The two refusals above are decided in grepLiteralPattern, which returns null and short-circuits before clipLongMatchLine ever runs. This one is decided a layer lower: argv carries a perfectly good literal pattern, so clipping is attempted, and only the per-line indexOf miss stops it. That is the shape of every context line grep prints under -A/-B/-C (separated by '-', not ':', and by definition not containing the match), so it is the common case, not a corner. Without the miss guard the line is head-clipped blind at offset 0 and whatever mattered on it is gone. HAND-DERIVED: the pattern is chosen to be a valid literal (no metachars, over the 3-char floor) that is absent from the CAPTURE fixture's line; the fixture itself is the real grep 3.0 output cited above.
  it('leaves a long line whole when a valid literal pattern is simply absent from it', () => {
    const absentButValid = 'pattern_not_present_on_this_line'
    expect(GREP_LONG_CAPTURE).not.toContain(absentButValid)
    const out = compress(f, GREP_LONG_CAPTURE, ['grep', '-rn', absentButValid, 'src/tool_filters/'])
    expect(out).toBe(GREP_LONG_CAPTURE.trimEnd())
    expect(out).not.toContain('chars elided')
  })

  it('leaves a line just under the cap untouched', () => {
    // HAND-DERIVED: 999 chars is one below GREP_MAX_LINE_CHARS, computed from the cap rather than from the clipper.
    const line = `src/a.ts:1:${'x'.repeat(999 - 'src/a.ts:1:'.length - 'NEEDLE'.length)}NEEDLE`
    const raw = `${line}\n${line}`
    const out = compress(f, raw, ['grep', '-rn', 'NEEDLE', '.'])
    expect(line.length).toBe(999)
    expect(out).toBe(raw)
  })

  it('keeps the bare lineno: field grep emits for a single explicit file', () => {
    // CAPTURE: `grep -n "written against invented output shipped broken" src/tool_filters/linters.ts` run with GNU grep 3.0 in this repo on 2026-09-01. Given one explicit file, grep omits the filename and prefixes the line number alone.
    const raw = fs.readFileSync(
      path.join(__dirname, 'fixtures', 'tool_output', 'grep-3.0-long-line-nofile.txt'),
      'utf-8',
    )
    const out = compress(f, raw, ['grep', '-n', LATE_PATTERN, 'src/tool_filters/linters.ts'])
    expect(out).toContain(LATE_PATTERN)
    // Must-not-drop: the line number, the only locator this output form carries.
    expect(out.startsWith('1443:')).toBe(true)
    expect(out.length).toBeLessThan(raw.trimEnd().length)
  })

  it('passes a short-lined result through byte-identically', () => {
    const out = compress(f, GREP_SHORT_CAPTURE, ['grep', '-rn', 'resolveMinNetSavingsBytes', 'src/tool_filters/'])
    expect(out).toBe(GREP_SHORT_CAPTURE.trimEnd())
  })
})

// A summary names a file only when a row or the command proves it. PROVENANCE: HAND-DERIVED rows in the `path:lineno:text` form the CAPTURE rows above show; the argv shapes are the ones the 2026-12-27 session transcripts held (`rg -n -t ts <word>`, `grep -n <word> tests/*.ts`, `rg -n -e A -e B <file>`).
describe('GrepFilter names only files a search really hit', () => {
  const f = new GrepFilter()
  const rows = (names: string[], perFile: number): string =>
    names.flatMap((n) => Array.from({ length: perFile }, (_, i) => `${n}:${i + 1}:  compressOutput(x)`)).join('\n')
  const bare = (n: number): string => Array.from({ length: n }, (_, i) => `${i + 1}:  alpha beta ${i}`).join('\n')
  const files17 = Array.from({ length: 17 }, (_, i) => `src/mod_${i}.ts`)

  it('a type flag with a value, hits in 17 files: the value is no operand and the real names show', () => {
    const out = compress(f, rows(files17, 3), ['rg', '-n', '-t', 'ts', 'compressOutput'])
    expect(out).toContain('grep: 51 matches across 17 files')
    expect(out).toContain('  src/mod_0.ts: 3 matches')
    expect(out).not.toContain('  compressOutput: ')
  })

  it('a glob operand is not a file: names come from the rows', () => {
    const names = Array.from({ length: 9 }, (_, i) => `tests/t_${i}.ts`)
    const out = compress(f, rows(names, 4), ['grep', '-n', 'compressOutput', 'tests/*.ts'])
    expect(out).toContain('grep: 36 matches across 9 files')
    expect(out).toContain('  tests/t_0.ts: 4 matches')
    expect(out).not.toContain('  tests/*.ts: ')
    expect(out).not.toContain('unattributed')
  })

  it('-e names the pattern, so the one operand left is the file', () => {
    const out = compress(f, bare(40), ['rg', '-n', '-e', 'alpha', '-e', 'beta', 'one.txt'])
    expect(out).toContain('grep: 40 matches across 1 file')
    expect(out).toContain('  one.txt: 40 matches')
  })

  it('-f names the pattern file, so the one operand left is the file', () => {
    const out = compress(f, bare(40), ['grep', '-n', '-f', 'pats.txt', 'one.txt'])
    expect(out).toContain('  one.txt: 40 matches')
    expect(out).not.toContain('  pats.txt')
  })

  it('names no file when bare rows meet a glob operand: the count stands alone', () => {
    const out = compress(f, bare(40), ['grep', '-n', 'alpha', 'tests/*.ts'])
    expect(out).toContain('grep: 40 matches')
    expect(out).not.toMatch(/across \d+ files?/)
    expect(out).not.toContain('*.ts: ')
  })

  it('names no file when bare rows meet a git revision operand', () => {
    const out = compress(f, bare(40), ['git', 'grep', '-n', 'alpha', 'HEAD~2'])
    expect(out).not.toContain('HEAD~2: ')
    expect(out).not.toMatch(/across \d+ files?/)
  })

  it('still names the one file of a one-file search', () => {
    const out = compress(f, bare(40), ['grep', '-n', 'alpha', 'notes.txt'])
    expect(out).toContain('grep: 40 matches across 1 file')
    expect(out).toContain('  notes.txt: 40 matches')
  })

  it('a value flag before the pattern does not shift it: -m 5 leaves the file in place', () => {
    const out = compress(f, bare(40), ['grep', '-n', '-m', '50', 'alpha', 'notes.txt'])
    expect(out).toContain('  notes.txt: 40 matches')
    expect(out).not.toContain('  alpha: ')
  })
})

// The tests above call compress; this one goes through apply, which is what ships and which cuts every line to its first 1000 chars after compress returns. PROVENANCE: HAND-DERIVED rows (a `path:lineno:` prefix, filler, one hit at a column the test sets); the row shape is the one the CAPTURE rows above show.
describe('GrepFilter keeps the hit of a long row in view through apply', () => {
  const f = new GrepFilter()
  const pre = 'src/a.ts:12:'
  const rowAt = (col: number, hit: string, total: number): string =>
    pre + 'x'.repeat(col - pre.length) + hit + 'y'.repeat(total - col - hit.length)
  const run = (row: string, argv: string[]): string => f.apply(row, '', 0, argv).text

  it('two alternatives, hit at column 1500', () => {
    const out = run(rowAt(1500, 'needle_two', 3000), ['grep', '-nE', 'needle_one|needle_two', 'src/a.ts'])
    expect(out).toContain('needle_two')
    expect(out).toContain(pre)
    expect(out).toContain('chars elided')
  })

  it('a basic-regex alternation written with a backslash bar finds either side', () => {
    const out = run(rowAt(1500, 'needle_one', 3000), ['grep', '-n', 'needle_one\\|needle_two', 'src/a.ts'])
    expect(out).toContain('needle_one')
  })

  it('-i finds the hit in another case', () => {
    const out = run(rowAt(1500, 'needle_two', 3000), ['grep', '-ni', 'NEEDLE_TWO', 'src/a.ts'])
    expect(out).toContain('needle_two')
  })

  it('each -e pattern is a hit', () => {
    const out = run(rowAt(1500, 'needle_two', 3000), ['rg', '-n', '-e', 'needle_one', '-e', 'needle_two', 'src/a.ts'])
    expect(out).toContain('needle_two')
  })

  it('smart case ignores case for an all-lowercase pattern', () => {
    const out = run(rowAt(1500, 'Needle_Two', 3000), ['rg', '-S', 'needle_two', 'src/a.ts'])
    expect(out).toContain('Needle_Two')
    expect(out).toContain('chars elided')
  })

  it('smart case with a capital in the pattern is an exact search', () => {
    const out = run(rowAt(1500, 'Needle_Two', 3000), ['rg', '-S', 'Needle_Two', 'src/a.ts'])
    expect(out).toContain('Needle_Two')
    expect(out).toContain('chars elided')
  })

  it('a hit that cannot be located keeps the 4000-char limit, not the general 1000', () => {
    const row = rowAt(1500, 'needle_two', 3000)
    const out = run(row, ['grep', '-n', 'nee+dle_two', 'src/a.ts'])
    expect(out).toContain('needle_two')
    expect(out).toBe(row)
  })

  it('a row of 5000 characters whose hit stands at column 20 stays short', () => {
    const out = run(rowAt(20, 'needle_one', 5000), ['grep', '-n', 'needle_one', 'src/a.ts'])
    expect(out).toContain('needle_one')
    expect(out.length).toBeLessThan(1100)
  })

  it('a row of 5000 characters with an alternation hit at column 20 is as short as a literal one', () => {
    const out = run(rowAt(20, 'needle_two', 5000), ['grep', '-nE', 'needle_one|needle_two', 'src/a.ts'])
    expect(out).toContain('needle_two')
    expect(out.length).toBeLessThan(1100)
  })

  it('the first hits of a long search keep the hit in view too', () => {
    const rows = Array.from({ length: 40 }, (_, i) => `src/f${i}.ts:3:${'x'.repeat(1500)}needle_two${'y'.repeat(1500)}`).join('\n')
    const out = run(rows, ['grep', '-rnE', 'needle_one|needle_two', 'src/'])
    expect(out).toContain('grep: 40 matches across 40 files')
    expect(out).toContain('needle_two')
  })
})

describe('RgFilter over-long line clipping', () => {
  const f = new RgFilter()

  it('applies the same centred clip to context-flag output', () => {
    const out = compress(f, GREP_LONG_CAPTURE, ['rg', '-C', '2', LATE_PATTERN, 'src/tool_filters/'])
    expect(out).toContain(LATE_PATTERN)
    expect(out).toContain('chars elided')
    expect(out.length).toBeLessThan(GREP_LONG_CAPTURE.trimEnd().length)
  })

  it('leaves short context output byte-identical', () => {
    const out = compress(f, GREP_SHORT_CAPTURE, ['rg', '-C', '2', 'resolveMinNetSavingsBytes', 'src/tool_filters/'])
    expect(out).toBe(GREP_SHORT_CAPTURE.trimEnd())
  })
})

// --------------------------------------------------------------------------- RgFilter ---------------------------------------------------------------------------

describe('RgFilter dispatch', () => {
  const f = new RgFilter()

  it('matches rg with a context flag', () => expect(f.matches(['rg', '-C', '3', 'foo', '.'])).toBe(true))
  it('matches grep (context-line stripping role)', () => expect(f.matches(['grep', '-C', '3', 'foo'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
  it('does not match rg/grep without a context flag (GrepFilter handles those)', () => {
    expect(f.matches(['rg', 'foo', '.'])).toBe(false)
    expect(f.matches(['grep', '-rn', 'TODO', '.'])).toBe(false)
    expect(f.matches(['grep', '-rnc', 'TODO', '.'])).toBe(false)
  })
  // PROVENANCE HAND-DERIVED: GNU grep and ripgrep both accept short flags joined into one word, with -A/-B/-C last in the cluster taking the digits that follow (or the next word), as in `grep -rnA3 pat .`.
  it('matches a context flag joined into a short-flag cluster', () => {
    expect(f.matches(['grep', '-rnA3', 'foo', '.'])).toBe(true)
    expect(f.matches(['rg', '-nC2', 'foo'])).toBe(true)
    expect(f.matches(['grep', '-rnB', '3', 'foo'])).toBe(true)
  })

  // FORMAT-DERIVED from `rg --help` (`--field-context-separator`, `--field-match-separator`), which let a search choose either separator freely. The filter tells a match from a context line by the character after the line number, so under `--field-match-separator=-` a real match arrives as `12-text` and is indistinguishable from the context it drops. Releasing the command is the only honest answer; compressing it would delete matches and then report them as suppressed context.
  it.each([
    ['--field-match-separator', '-'],
    ['--field-context-separator', ':'],
  ])('releases a context search that redefines %s', (flag, value) => {
    expect(f.matches(['rg', '-C', '3', `${flag}=${value}`, 'foo', 'a.ts'])).toBe(false)
    expect(f.matches(['rg', '-C', '3', flag, value, 'foo', 'a.ts'])).toBe(false)
  })
})

describe('RgFilter compression', () => {
  const f = new RgFilter()
  const argv = ['rg', '-n', '-C', '3', 'error']

  // CAPTURE: line shapes from `rg -n -C 1 "_RG_GROUP_THRESHOLD" src/tool_filters/shell_file.ts src/tool_filters/helpers.ts`, run in this repo on 2026-09-22 -- context as `path-LINENO-text`, matches as `path:LINENO:text`, groups divided by a bare `--`. The separator is load-bearing and was missing here: without a `--` line the filter returns its input untouched, so the old shorter-than-input assertion was satisfied by the trailing blank alone and this test passed without the compression path ever running.
  it('strips context lines when output is large with many context groups', () => {
    const groups: string[] = []
    // Ten groups: above _RG_GROUP_THRESHOLD the filter elides whole groups instead of stripping context lines, and the context lines are what this asserts on. Forty lines still clears _RG_CONTEXT_THRESHOLD (30).
    for (let i = 0; i < 10; i++) {
      groups.push(`src/a_${i}.ts-5-  before context line`)
      groups.push(`src/a_${i}.ts:6: error found here`)
      groups.push(`src/a_${i}.ts-7-  after context line`)
      groups.push('--')
    }
    const out = compress(f, groups.join('\n'), argv)
    expect(out).not.toContain('before context line')
    expect(out).not.toContain('after context line')
    // Must-not-drop: every match line survives. Dropping those too would shorten the output further and satisfy a size-only assertion.
    for (let i = 0; i < 10; i++) expect(out).toContain(`src/a_${i}.ts:6: error found here`)
  })

  it('passes through small output (stripped of trailing whitespace)', () => {
    const small = 'src/foo.ts:5: error here\nsrc/foo.ts:6: context'
    expect(compress(f, small, argv)).toBe(small.trimEnd())
  })

  // CAPTURE for the line shapes: `rg -n -C 1 "_RG_GROUP_THRESHOLD" src/tool_filters/shell_file.ts src/tool_filters/helpers.ts` run in this repo on 2026-09-22 printed context as `path-LINENO-text` and matches as `path:LINENO:text`, separated by a bare `--`. FORMAT-DERIVED for the flag: `rg --help` prints `-r, --replace <REPLACEMENT_TEXT>`, where grep prints `-r, --recursive` with no placeholder. One shared glued-value set could not hold both, and it was built for grep's reading, so every letter of an rg replacement string was scanned as a clustered flag -- the `l` in `-rlfoo` reading as `--files-with-matches` and releasing whole the context dump the filter was called to compress.
  it('reads an rg replacement value as a value, not as more clustered flags', () => {
    const groups: string[] = []
    // Ten groups, not more: above _RG_GROUP_THRESHOLD the filter drops whole groups instead of stripping context lines, and the context lines are what this assertion reads.
    for (let i = 0; i < 10; i++) {
      groups.push(`src/a_${i}.ts-5-  before context line`)
      groups.push(`src/a_${i}.ts:6: error found here`)
      groups.push(`src/a_${i}.ts-7-  after context line`)
      groups.push('--')
    }
    const out = compress(f, groups.join('\n'), ['rg', '-n', '-C', '3', '-rlfoo', 'error'])
    // The context lines are what compression removes, so their absence is the signal. A line count alone is not: releasing the input whole also drops its trailing blank and so comes in one line under it.
    expect(out).not.toContain('before context line')
    expect(out).toContain('error found here')
  })
})

describe('RgFilter context lines only where the output carries line numbers', () => {
  const f = new RgFilter()
  // HAND-DERIVED: a changelog search, 9 groups of one dated heading (the match) and three body lines. Without a line-number flag the output has no number column, so `2025-01-0N Release N` is a match whose text starts with digits and a dash, the shape a numbered context line has. A piped `rg -C1` printed `path-text` / `path:text` with no numbers (CAPTURE: ripgrep 15.2.0 on this repo, 2026-12-27).
  const plain = (): string => {
    const out: string[] = []
    for (let i = 1; i <= 9; i++) out.push(`2025-01-0${i} Release ${i}`, `- change ${i} a`, `- change ${i} b`, `- change ${i} c`, '--')
    return out.join('\n')
  }
  // HAND-DERIVED: the same groups as `grep -n -C4` prints them, match as `N:text` and context as `N-text`
  const numbered = (): string => {
    const out: string[] = []
    for (let i = 1; i <= 9; i++) out.push(`${10 * i}:2025-01-0${i} Release ${i}`, `${10 * i + 1}-- change ${i} a`, `${10 * i + 2}-- change ${i} b`, `${10 * i + 3}-- change ${i} c`, '--')
    return out.join('\n')
  }

  it('keeps every dated heading of plain `grep -C4` output with no -n', () => {
    const out = compress(f, plain(), ['grep', '-m', '9', '-C4', '^2025', 'CHANGELOG.md'])
    for (let i = 1; i <= 9; i++) expect(out).toContain(`2025-01-0${i} Release ${i}`)
    expect(out).not.toContain('context lines suppressed')
  })

  it('keeps every dated heading of `rg -C2` output with no -n', () => {
    const out = compress(f, plain(), ['rg', '-C2', '^2025', 'CHANGELOG.md'])
    for (let i = 1; i <= 9; i++) expect(out).toContain(`2025-01-0${i} Release ${i}`)
    expect(out).not.toContain('context lines suppressed')
  })

  it.each([
    ['grep', ['grep', '-n', '-C4', '^2025', 'CHANGELOG.md']],
    ['a short bundle', ['grep', '-rnC4', '^2025', '.']],
    ['a long form', ['grep', '--line-number', '--context=4', '^2025', 'CHANGELOG.md']],
    ['rg', ['rg', '-n', '-C2', '^2025', 'CHANGELOG.md']],
  ])('still drops the context lines of numbered %s output and keeps each match', (_name, argv) => {
    const out = compress(f, numbered(), argv)
    expect(out).not.toContain('change 3 a')
    expect(out).toContain('context lines suppressed')
    for (let i = 1; i <= 9; i++) expect(out).toContain(`${10 * i}:2025-01-0${i} Release ${i}`)
  })

  // HAND-DERIVED: a dated log where every printed line, match or context, starts with a date, so the all-lines-numbered fallback read each one as `<digits>-`.
  const dated = (): string => {
    const out: string[] = []
    for (let i = 1; i <= 9; i++) out.push(`2025-01-0${i} Release ${i}`, `2025-01-0${i} note a`, `2025-01-0${i} note b`, `2025-01-0${i} note c`, '--')
    return out.join('\n')
  }

  it.each([
    ['grep', ['grep', '-C2', 'Release', 'log.txt']],
    ['rg', ['rg', '-C2', 'Release', 'log.txt']],
  ])('keeps every all-date line of %s output when argv has no line-number flag', (_name, argv) => {
    const out = compress(f, dated(), argv)
    for (let i = 1; i <= 9; i++) {
      expect(out).toContain(`2025-01-0${i} Release ${i}`)
      expect(out).toContain(`2025-01-0${i} note a`)
      expect(out).toContain(`2025-01-0${i} note c`)
    }
    expect(out).not.toContain('context lines suppressed')
  })

  it('treats -N after -n as no line numbers', () => {
    const out = compress(f, plain(), ['rg', '-n', '-N', '-C2', '^2025', 'CHANGELOG.md'])
    for (let i = 1; i <= 9; i++) expect(out).toContain(`2025-01-0${i} Release ${i}`)
  })
})

// --------------------------------------------------------------------------- LsFilter ---------------------------------------------------------------------------

describe('LsFilter dispatch', () => {
  const f = new LsFilter()

  it('matches ls', () => expect(f.matches(['ls'])).toBe(true))
  it('matches ls -la', () => expect(f.matches(['ls', '-la'])).toBe(true))
  it('matches ls --color=auto', () => expect(f.matches(['ls', '--color=auto'])).toBe(true))
  it('matches dir on Windows', () => expect(f.matches(['dir'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('LsFilter compression', () => {
  const f = new LsFilter()
  const argv = ['ls', '-la']

  it('passes through when at or below threshold (25 entries)', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `-rw-r--r-- 1 user group 100 Jan 1 file${i}.ts`)
    const out = lines.join('\n')
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large directory listing', () => {
    const total = 'total 1024'
    const lines = [total, ...Array.from({ length: 80 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 file${i}.ts`)]
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })

  // HAND-DERIVED: `ls -lR` prints each folder as `<path>:` above its own `total` and entries. A header was refused when its first letter was one of the long-format type letters (d, l, c, b, p, s) or when it held a space, so those folders' headers were read as entries and dropped past the cap.
  it.each(['docs:', 'lib:', 'drwx-notes:', 'my docs:', 'src:', 'bin:', './my docs:'])('keeps the folder header %s of a recursive listing as a header', (header) => {
    const section = (tag: string) => [`total 64`, ...Array.from({ length: 14 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 ${tag}${i}.ts`)]
    const lines = ['.:', ...section('top'), '', header, ...section('inner')]
    const out = compress(f, lines.join('\n'), ['ls', '-lR'])
    expect(out.split('\n')).toContain(header)
    expect(out).toContain('inner0.ts')
    expect(out).toContain('top0.ts')
    // The long-format entry rows still count as entries, not headers: each section is capped on its own.
    expect(out.match(/more entries/g)?.length).toBe(2)
  })

  it('keeps an ls error line verbatim when the listing runs past the entry cap', () => {
    const listing = Array.from({ length: 30 }, (_, i) => `file${i}.ts`)
    // CAPTURE: GNU ls 8.32 on this host, `ls -l missing.txt` (2026-12-24)
    const stderr = "ls: cannot access 'missing.txt': No such file or directory"
    const out = compress(f, listing.join('\n'), ['ls', '-1', 'sub', 'missing.txt'], { stderr })
    expect(out.split('\n')).toContain(stderr)
    expect(out).toContain('more entries')
  })

  it('keeps permission and missing-operand errors verbatim past the cap', () => {
    const listing = Array.from({ length: 30 }, (_, i) => `file${i}.ts`)
    // HAND-DERIVED: GNU prints "cannot open directory"; BSD and busybox print "<name>: Permission denied"
    const errors = [
      "ls: cannot open directory 'locked': Permission denied",
      'ls: locked2: Permission denied',
      'ls: gone: No such file or directory',
    ]
    const out = compress(f, listing.join('\n'), ['ls', 'locked', 'locked2', 'gone'], { stderr: errors.join('\n') })
    for (const line of errors) expect(out.split('\n')).toContain(line)
  })

  it('counts a listing row whose file name contains error text as an entry', () => {
    // HAND-DERIVED: a long-format row whose file name reads like an error
    const rows = Array.from({ length: 30 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 Permission denied ${i}`)
    const out = compress(f, rows.join('\n'), argv)
    expect(out).toContain('20 more entries')
    expect(out).not.toContain('Permission denied 29')
  })
})

describe('LsFilter dir.exe output', () => {
  const f = new LsFilter()
  const argv = ['dir']

  it('recognizes dir.exe banner/summary and keeps directories out of the extension summary', () => {
    const dirEntries = ['.', '..', 'node_modules', 'src', 'tests']
      .map(name => `07/01/2026  09:30 AM    <DIR>          ${name}`)
    const fileEntries = [
      ...Array.from({ length: 5 }, (_, i) => `06/30/2026  08:00 AM             1,${100 + i} file${i}.json`),
      ...Array.from({ length: 5 }, (_, i) => `06/30/2026  08:00 AM             2,${100 + i} file${5 + i}.md`),
      ...Array.from({ length: 5 }, (_, i) => `06/30/2026  08:00 AM             3,${100 + i} file${10 + i}.ts`),
    ]
    const lines = [
      ' Volume in drive C is Windows',
      ' Volume Serial Number is 1234-ABCD',
      '',
      ' Directory of C:/Users/me/Projects/token-goat',
      '',
      ...dirEntries,
      ...fileEntries,
      '              15 File(s)         45,678 bytes',
      '               5 Dir(s)  98,765,432 bytes free',
    ]
    const out = compress(f, lines.join('\n'), argv)

    // Banner lines pass through untouched, not folded into the entry list
    expect(out).toContain('Volume in drive C is Windows')
    expect(out).toContain('Directory of C:/Users/me/Projects/token-goat')

    // The trailing summary must survive truncation, not be silently dropped
    expect(out).toContain('15 File(s)')
    expect(out).toContain('5 Dir(s)')

    // <DIR> rows must not pollute the extension-based hidden-entries summary
    expect(out).not.toContain('other×')
    expect(out).not.toContain('.×')
  })
})

describe('LsFilter extension-summary escaping (regression: $/$&/$$)', () => {
  const f = new LsFilter()
  const argv = ['ls', '-la']

  it('preserves literal $& in file extensions when building hidden-entry marker (String.replace special sequence)', () => {
    // Regression test for: _LS_HIDDEN_MARKER_EXT.replace('{ext_summary}', extPart) where extPart contains `$&` (which JS String.replace treats as a special sequence).
    //
    // The filter must compress large directory listings and emit a marker like: "[token-goat: 5 more entries — by type: .ts×8 .js×4 .c$&d×1 other×0]"
    //
    // If the bug exists, JavaScript's String.replace will interpret `$&` in the replacement string as "re-insert the matched text", corrupting the output.
    //
    // Use a large enough listing to force compression (> _LS_MAX_ENTRIES = 10).
    const lines = [
      'total 1024',
      ...Array.from({ length: 80 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 file${i}.ts`),
    ]
    // Inject a file with $& in the name into the list (as if it were in the real directory)
    lines.push('-rw-r--r-- 1 u g 300 Jan 1 weird.c$&d')

    const out = compress(f, lines.join('\n'), argv)

    // Output should be compressed
    expect(out.split('\n').length).toBeLessThan(lines.length)

    // The marker line with extension summary should exist
    expect(out).toContain('[token-goat:')
    expect(out).toContain('by type:')

    // CRITICAL: the marker must preserve the literal `.c$&d` in the extension summary. If the bug exists (unfixed .replace), $& is re-interpreted as the matched placeholder, corrupting the text. We assert the literal string is present.
    expect(out).toContain('.c$&d×1')
  })

  it('preserves literal $$ in file extensions when building hidden-entry marker', () => {
    // Similar to above: test the $$ special sequence (which JS treats as a literal $ in replacements).
    const lines = [
      'total 1024',
      ...Array.from({ length: 80 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 file${i}.ts`),
      '-rw-r--r-- 1 u g 300 Jan 1 weird.c$$d',
    ]

    const out = compress(f, lines.join('\n'), argv)

    expect(out.split('\n').length).toBeLessThan(lines.length)
    expect(out).toContain('[token-goat:')
    expect(out).toContain('.c$$d×1')
  })

  it('the "by type" extension breakdown only counts elided entries, not the ones already shown (LSEXT-DOUBLECOUNT regression)', () => {
    // 80 .ts + 50 .js = 130 entries; _LS_MAX_ENTRIES (10) are shown verbatim, so exactly 120 are elided. The by-type breakdown must describe only those 120 elided entries -- its per-extension counts must sum to 120, not to the full 130-entry listing (which would double-count the 10 already-visible entries in the marker text).
    const lines = [
      'total 1024',
      ...Array.from({ length: 80 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 file${i}.ts`),
      ...Array.from({ length: 50 }, (_, i) => `-rw-r--r-- 1 u g 100 Jan 1 file${i}.js`),
    ]

    const out = compress(f, lines.join('\n'), argv)
    const marker = out.split('\n').find((l) => l.includes('by type:'))
    expect(marker).toBeDefined()
    expect(marker).toContain('120 more entries')

    const counts = [...marker!.matchAll(/×(\d+)/g)].map((m) => Number(m[1]))
    const sum = counts.reduce((a, b) => a + b, 0)
    expect(sum).toBe(120)
  })
})

// --------------------------------------------------------------------------- EzaFilter ---------------------------------------------------------------------------

describe('EzaFilter dispatch', () => {
  const f = new EzaFilter()

  it('matches eza', () => expect(f.matches(['eza'])).toBe(true))
  it('matches exa (legacy)', () => expect(f.matches(['exa'])).toBe(true))
  it('matches eza --tree', () => expect(f.matches(['eza', '--tree'])).toBe(true))
  // A bare `ls` with no eza-only flag is a real GNU/BSD ls invocation, not an aliased eza -- must fall through to LsFilter, not be claimed here.
  it('does not match a plain ls with no eza-only flag', () => expect(f.matches(['ls'])).toBe(false))
  it('does not match ls -la', () => expect(f.matches(['ls', '-la'])).toBe(false))
  // `alias ls=eza` means token-goat only ever sees the literal "ls ..." command text; an eza-only flag on the 'ls' binary is the only signal available to tell the two apart.
  it('matches ls --tree (aliased eza)', () => expect(f.matches(['ls', '--tree'])).toBe(true))
  it('matches ls --icons (aliased eza)', () => expect(f.matches(['ls', '--icons'])).toBe(true))
  it('matches ls --git (aliased eza)', () => expect(f.matches(['ls', '--git'])).toBe(true))
})

describe('EzaFilter compression', () => {
  const f = new EzaFilter()
  const argv = ['eza', '--long', '--git']

  it('passes through when below threshold (≤30 non-empty lines)', () => {
    const out = 'src/\ntests/\npackage.json'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('compresses large eza output', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `drwxr-xr-x - user ${String(i).padStart(3)} Jan 1 dir${i}`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })
})

// --------------------------------------------------------------------------- TreeFilter ---------------------------------------------------------------------------

describe('TreeFilter dispatch', () => {
  const f = new TreeFilter()

  it('matches tree', () => expect(f.matches(['tree'])).toBe(true))
  it('matches tree -L 3', () => expect(f.matches(['tree', '-L', '3'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('TreeFilter compression', () => {
  const f = new TreeFilter()
  const argv = ['tree']

  it('passes through a small tree', () => {
    const out = '.\n├── src\n│   └── index.ts\n└── package.json\n\n1 directory, 2 files'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('collapses depth-3 entries when a parent has many children', () => {
    // TreeFilter collapses depth≥3 entries (two levels of │ indentation). Structure: . → src → components → [many files at depth 3]
    const lines = [
      '.',
      '├── src',
      '│   └── components',
      ...Array.from({ length: 25 }, (_, i) => `│   │   ├── Component${i}.tsx`),
      '└── package.json',
      '',
      '1 directory, 27 files',
    ]
    const out = compress(f, lines.join('\n'), argv)
    expect(out).toMatch(/\d+ items/)
  })
})

// --------------------------------------------------------------------------- FdFilter ---------------------------------------------------------------------------

describe('FdFilter dispatch', () => {
  const f = new FdFilter()

  it('matches fd', () => expect(f.matches(['fd', '.ts'])).toBe(true))
  it('matches fdfind', () => expect(f.matches(['fdfind', '.ts'])).toBe(true))
  it('matches find', () => expect(f.matches(['find', '.', '-name', '*.ts'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('FdFilter compression', () => {
  const f = new FdFilter()
  const argv = ['fd', '.ts']

  it('passes through when below threshold (≤40 entries)', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `src/file${i}.ts`)
    const out = lines.join('\n')
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large fd output', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `src/path/file${i}.ts`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })
})

// --------------------------------------------------------------------------- WcFilter ---------------------------------------------------------------------------

describe('WcFilter dispatch', () => {
  const f = new WcFilter()

  it('matches wc', () => expect(f.matches(['wc', '-l', 'file.txt'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('WcFilter compression', () => {
  const f = new WcFilter()
  const argv = ['wc', '-l']

  it('strips leading whitespace from wc -l lines', () => {
    // wc -l outputs leading spaces; WcFilter strips them
    const out = '  42 file.txt\n  42 total'
    const result = compress(f, out, argv)
    expect(result).toContain('42 file.txt')
    expect(result).toContain('42 total')
    expect(result).not.toMatch(/^\s+\d/)
  })

  it('preserves all lines — WcFilter normalises but does not truncate', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `  ${100 + i} src/file${i}.ts`)
    lines.push('  9600 total')
    const result = compress(f, lines.join('\n'), argv)
    expect(result).toContain('total')
    // Line count stays the same (just leading whitespace stripped)
    expect(result.split('\n').length).toBe(lines.length)
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- BatFilter ---------------------------------------------------------------------------

describe('BatFilter dispatch', () => {
  const f = new BatFilter()

  it('matches bat', () => expect(f.matches(['bat', 'file.ts'])).toBe(true))
  it('matches batcat', () => expect(f.matches(['batcat', 'file.ts'])).toBe(true))
  it('does not match cat', () => expect(f.matches(['cat', 'file.ts'])).toBe(false))
})

describe('BatFilter compression', () => {
  const f = new BatFilter()
  const argv = ['bat', 'src/index.ts']

  it('strips bat box-drawing border lines', () => {
    const out = [
      '───────┬──────────────────',
      '       │ File: src/index.ts',
      '───────┼──────────────────',
      '   1   │ export function foo() {',
      '   2   │   return 42',
      '   3   │ }',
      '───────┴──────────────────',
    ].join('\n')
    const result = compress(f, out, argv)
    expect(result).not.toContain('───────┬')
    expect(result).not.toContain('───────┴')
    expect(result).toContain('export function foo()')
  })

  it('passes through content lines without separators', () => {
    const out = '   1   │ line one\n   2   │ line two'
    const result = compress(f, out, argv)
    expect(result).toContain('line one')
    expect(result).toContain('line two')
  })
})

// --------------------------------------------------------------------------- DeltaFilter ---------------------------------------------------------------------------

describe('DeltaFilter dispatch', () => {
  const f = new DeltaFilter()

  it('matches delta', () => expect(f.matches(['delta'])).toBe(true))
  it('does not match diff', () => expect(f.matches(['diff'])).toBe(false))
})

describe('DeltaFilter compression', () => {
  const f = new DeltaFilter()
  const argv = ['delta']

  it('strips delta horizontal-rule separator lines', () => {
    const out = [
      '─────────────────────────────────',
      'src/index.ts',
      '─────────────────────────────────',
      '+added line',
      '-removed line',
    ].join('\n')
    const result = compress(f, out, argv)
    expect(result).not.toMatch(/^─+$/m)
    expect(result).toContain('+added line')
    expect(result).toContain('-removed line')
  })
})

// --------------------------------------------------------------------------- FzfFilter ---------------------------------------------------------------------------

describe('FzfFilter dispatch', () => {
  const f = new FzfFilter()

  it('matches fzf', () => expect(f.matches(['fzf'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('FzfFilter compression', () => {
  const f = new FzfFilter()
  const argv = ['fzf']

  it('passes through small output (stripped of trailing whitespace)', () => {
    const out = 'src/index.ts'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large fzf output', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `src/path/to/file${i}.ts`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').filter(Boolean).length).toBeLessThan(lines.length)
  })
})

// --------------------------------------------------------------------------- LazyGitFilter ---------------------------------------------------------------------------

describe('LazyGitFilter dispatch', () => {
  const f = new LazyGitFilter()

  it('matches lazygit', () => expect(f.matches(['lazygit'])).toBe(true))
  it('does not match git', () => expect(f.matches(['git'])).toBe(false))
})

describe('LazyGitFilter compression', () => {
  const f = new LazyGitFilter()
  const argv = ['lazygit']

  it('replaces TUI ANSI escape output with a note', () => {
    const out = '\x1b[2J\x1b[H\x1b[?1049hLazygit TUI screen content'
    const result = compress(f, out, argv)
    expect(result.toLowerCase()).toMatch(/lazygit|tui|interactive/)
  })

  it('passes through non-TUI output (trailing whitespace stripped)', () => {
    const out = 'plain text output'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })
})

// --------------------------------------------------------------------------- JqFilter ---------------------------------------------------------------------------

describe('JqFilter dispatch', () => {
  const f = new JqFilter()

  it('matches jq', () => expect(f.matches(['jq', '.', 'file.json'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('JqFilter compression', () => {
  const f = new JqFilter()
  const argv = ['jq', '.']

  it('passes through small JSON output (trailing whitespace stripped)', () => {
    const out = '{\n  "key": "value"\n}'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large jq output (>200 non-empty lines)', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `  "key${i}": "value${i}",`)
    const out = `{\n${lines.join('\n')}\n}`
    const result = compress(f, out, argv)
    expect(result.split('\n').length).toBeLessThan(out.split('\n').length)
  })
})

// --------------------------------------------------------------------------- YqFilter ---------------------------------------------------------------------------

describe('YqFilter dispatch', () => {
  const f = new YqFilter()

  it('matches yq', () => expect(f.matches(['yq', '.version', 'file.yaml'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('YqFilter compression', () => {
  const f = new YqFilter()
  const argv = ['yq', '.']

  it('passes through small YAML output (trailing whitespace stripped)', () => {
    const out = 'name: my-app\nversion: 1.0.0'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large yq output (>150 non-empty lines)', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `key${i}: value${i}`)
    const out = lines.join('\n')
    const result = compress(f, out, argv)
    expect(result.split('\n').length).toBeLessThan(lines.length)
  })
})

// --------------------------------------------------------------------------- CurlFilter ---------------------------------------------------------------------------

describe('CurlFilter dispatch', () => {
  const f = new CurlFilter()

  it('matches curl', () => expect(f.matches(['curl', 'https://example.com'])).toBe(true))
  it('matches wget', () => expect(f.matches(['wget', 'https://example.com'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('CurlFilter compression', () => {
  const f = new CurlFilter()
  const argv = ['curl', '-v', 'https://api.example.com/data']

  // CAPTURE. `curl -o /dev/null https://registry.npmjs.org/token-goat` on Windows, curl 8.x, stderr only, 2026-09-22. Two things here are not what a hand-written fixture would have guessed and both matter: the Time Total/Spent/Left columns are blank rather than `--:--:--`, so anchoring the row pattern on a time triple would stop matching a real meter; and every frame after the header arrives `\r`-separated inside ONE newline-terminated line, so the row pattern has to survive a leading `\r` and must not assume one frame per line.
  const CAPTURED_CURL_METER =
    '  % Total    % Received % Xferd  Average Speed  Time    Time    Time   Current\r\n' +
    '                                 Dload  Upload  Total   Spent   Left   Speed\r\n' +
    '\r  0      0   0      0   0      0      0      0                              0' +
    '\r100 311.2k 100 311.2k   0      0  1.33M      0                              0' +
    '\r100 311.2k 100 311.2k   0      0  1.32M      0                              0\r\n'

  it('still strips a real progress meter', () => {
    const out = f.compress('{"name":"token-goat"}', CAPTURED_CURL_METER, 0, ['curl', 'https://registry.npmjs.org/token-goat'])
    expect(out).toContain('{"name":"token-goat"}')
    expect(out).not.toContain('311.2k')
    expect(out).not.toContain('% Total')
  })

  it('keeps a numeric body that no meter header introduced', () => {
    // A response body of whitespace-separated numbers has the same shape as a meter frame -- four or five integers in a row -- so matching on that shape alone deleted the entire body of any numeric data fetch and reported it as `dropped N progress lines`, a note that was wrong about what it dropped as well as that it dropped it. The meter header is the thing no data table produces, so it is what gates the row match.
    const rows = Array.from({ length: 60 }, (_, i) => `${i + 1} ${i * 2} ${i * 3} ${i * 4} ${i * 5}`)
    const out = f.compress(rows.join('\n'), '', 0, ['curl', '-s', 'https://example.com/data.txt'])
    expect(out).toContain('7 12 18 24 30')
    expect(out).toContain('60 118 177 236 295')
    expect(out).not.toContain('progress lines')
  })

  it('keeps an indented numeric body that no meter header introduced', () => {
    const rows = Array.from({ length: 60 }, (_, i) => `   ${i + 1}   ${i * 2}   ${i * 3}   ${i * 4}   ${i * 5}`)
    const out = f.compress(rows.join('\n'), '', 0, ['curl', '-s', 'https://example.com/data.txt'])
    expect(out).toContain('7   12   18   24   30')
    expect(out).not.toContain('progress lines')
  })

  it('strips verbose metadata headers from curl -v output', () => {
    const out = [
      '*   Trying 93.184.216.34:443...',
      '* Connected to example.com (93.184.216.34) port 443',
      '* ALPN: offers h2',
      '> GET /data HTTP/2',
      '> Host: api.example.com',
      '> User-Agent: curl/8.0.0',
      '> Accept: */*',
      '>',
      '< HTTP/2 200',
      '< content-type: application/json',
      '<',
      '{"result": "ok"}',
    ].join('\n')
    const result = compress(f, out, argv)
    expect(result).toContain('{"result": "ok"}')
    expect(result.split('\n').length).toBeLessThan(out.split('\n').length)
  })

  // PROVENANCE CAPTURE: `curl -s file:///<path>/notes.md` on curl 8.18.0 (Windows) printed the file bytes unchanged, so a plain `curl -s` of a Markdown file carries `* item` and `> quote` lines in its body. The file text is HAND-DERIVED.
  it('keeps Markdown bullet and quote lines of a body fetched without -v', () => {
    const body = ['# Notes', '* first item', '* second item', '> a quoted line', '< not a header', 'plain'].join('\n')
    const result = compress(f, body, ['curl', '-s', 'https://example.com/notes.md'])
    for (const line of ['* first item', '* second item', '> a quoted line', '< not a header']) expect(result).toContain(line)
    expect(result).not.toMatch(/dropped \d+ (?:connection-metadata|request-header|response-header)/)
  })

  it('still strips verbose metadata when the cluster of short flags carries v (-sv)', () => {
    const out = ['* Connected to example.com', '> GET / HTTP/1.1', '< HTTP/1.1 200 OK', '{"ok":1}'].join('\n')
    const result = compress(f, out, ['curl', '-sv', 'https://example.com/'])
    expect(result).not.toContain('Connected to')
    expect(result).toContain('{"ok":1}')
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })

  it('keeps the HTTP status line and useful response headers through the real apply() pipeline when curl emits \\r\\r\\n per verbose line (observed on Windows), not just the direct compress() call', () => {
    // Real curl -v on Windows terminates each `> `/`< ` verbose line with its own \r\n on top of the stream's own line ending, producing a literal \r\r\n. apply() runs normalise() (CRLF collapse + stripProgress) before compressBody ever sees the text -- this is the production path, unlike the bare compress() calls above which bypass normalise() entirely.
    const stderr = [
      '*   Trying 93.184.216.34:443...\r',
      '> GET /data HTTP/1.1\r\r',
      '> Host: api.example.com\r\r',
      '> \r\r',
      '< HTTP/1.1 200 OK\r\r',
      '< content-type: application/json\r\r',
      '< \r\r',
    ].join('\n')
    const stdout = '{"result": "ok"}'
    const result = f.apply(stdout, stderr, 0, argv)
    expect(result.text).toContain('HTTP/1.1 200 OK')
    expect(result.text).toContain('content-type: application/json')
    expect(result.text).toContain('{"result": "ok"}')
  })
})

// --------------------------------------------------------------------------- RsyncFilter ---------------------------------------------------------------------------

describe('RsyncFilter dispatch', () => {
  const f = new RsyncFilter()

  it('matches rsync', () => expect(f.matches(['rsync', '-avz', 'src/', 'dst/'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('RsyncFilter compression', () => {
  const f = new RsyncFilter()
  const argv = ['rsync', '-avz', '--progress', 'src/', 'dst/']

  it('passes through small rsync output (trailing whitespace stripped)', () => {
    // Non-path lines (no `/` except in summary) pass through
    const out = 'sending incremental file list\nfile.txt\n\nsent 100 bytes'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('drops per-file transfer lines that are file paths and adds a note', () => {
    const lines = [
      'sending incremental file list',
      // These file paths contain '/' and get dropped
      ...Array.from({ length: 30 }, (_, i) => `src/path/to/file${i}.dat`),
      '',
      'sent 65536 bytes  received 512 bytes  44032.00 bytes/sec',
    ]
    const out = compress(f, lines.join('\n'), argv)
    // Summary line preserved
    expect(out).toContain('sent')
    // Output should be shorter — file paths dropped
    expect(out.split('\n').length).toBeLessThan(lines.length)
    // Suppression note added
    expect(out).toMatch(/collapsed \d+ per-file/)
  })

  // Fixture provenance: HAND-DERIVED (dry-run, itemize and deleting lines written by hand from rsync's documented output shape; no rsync capture on this host).
  it('dry run keeps the path list and deleting lines', () => {
    const out = [
      'sending incremental file list',
      'src/path/to/file0.dat',
      'src/path/to/file1.dat',
      'deleting old/stale.dat',
      '',
      'sent 120 bytes  received 12 bytes  264.00 bytes/sec',
      'total size is 0  speedup is 0.00 (DRY RUN)',
    ].join('\n')
    const result = compress(f, out, ['rsync', '-avn', 'src/', 'dst/'])
    expect(result).toContain('src/path/to/file0.dat')
    expect(result).toContain('deleting old/stale.dat')
    expect(result).toContain('(DRY RUN)')
    expect(compress(f, out, ['rsync', '--dry-run', 'src/', 'dst/'])).toContain('src/path/to/file0.dat')
  })

  it('itemize keeps the path list', () => {
    const out = '>f+++++++++ src/path/to/new.dat\n.d..t...... src/path/to/\n\nsent 10 bytes'
    expect(compress(f, out, ['rsync', '-avi', 'src/', 'dst/'])).toContain('>f+++++++++ src/path/to/new.dat')
  })

  it('a value option letter in a cluster does not make a later n look like dry run', () => {
    // -vTn: the n is the value of -T, so this is a real run and its path line collapses
    const out = 'src/path/to/file0.dat\nsent 10 bytes'
    expect(compress(f, out, ['rsync', '-vTn', 'src/', 'dst/'])).toMatch(/collapsed 1 per-file/)
  })

  it('deleting lines in a real run are kept up to a cap, then counted', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `deleting old/file${i}.dat`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out).toContain('deleting old/file49.dat')
    expect(out).not.toContain('deleting old/file50.dat')
    expect(out).toMatch(/collapsed 10 more deleting lines/)
  })
})

// --------------------------------------------------------------------------- DiffFilter ---------------------------------------------------------------------------

describe('DiffFilter dispatch', () => {
  const f = new DiffFilter()

  it('matches diff', () => expect(f.matches(['diff', 'a.txt', 'b.txt'])).toBe(true))
  it('matches diff -u', () => expect(f.matches(['diff', '-u', 'a.txt', 'b.txt'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('DiffFilter compression', () => {
  const f = new DiffFilter()
  const argv = ['diff', '-u', 'a.txt', 'b.txt']

  it('passes through small diff output (≤50 non-empty lines, trailing whitespace stripped)', () => {
    const out = '--- a.txt\n+++ b.txt\n@@ -1,2 +1,2 @@\n-old line\n+new line'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('compresses large unified diff across many files', () => {
    const fileDiffs: string[] = []
    for (let i = 0; i < 25; i++) {
      fileDiffs.push(`--- a/file${i}.ts`)
      fileDiffs.push(`+++ b/file${i}.ts`)
      for (let h = 0; h < 5; h++) {
        fileDiffs.push(`@@ -${h * 10 + 1},5 +${h * 10 + 1},5 @@`)
        for (let j = 0; j < 4; j++) fileDiffs.push(` context line`)
        fileDiffs.push(`-old line ${h}`)
        fileDiffs.push(`+new line ${h}`)
      }
    }
    const out = compress(f, fileDiffs.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(fileDiffs.length)
  })

  it('does not double-count files for diff -ru with command-echo lines (recursive diff)', () => {
    const fileCount = 25
    const parts: string[] = []
    for (let i = 0; i < fileCount; i++) {
      parts.push(`diff -ru a/file${i}.ts b/file${i}.ts`)
      parts.push(`--- a/file${i}.ts\t2024-01-01 00:00:00.000000000 +0000`)
      parts.push(`+++ b/file${i}.ts\t2024-01-01 00:00:01.000000000 +0000`)
      parts.push('@@ -1,3 +1,3 @@')
      parts.push(' context line')
      parts.push('-old line')
      parts.push('+new line')
    }
    const out = compress(f, parts.join('\n'), ['diff', '-ru', 'a', 'b'])
    // Each of the 25 files must be counted once, not twice (echo line + header both matching the file-header regex)
    expect(out).toContain(`large diff (${fileCount} files)`)
    expect(out).not.toContain(`large diff (${fileCount * 2} files)`)
  })

  it('does not treat a removed line starting with "-- " as a spurious file boundary', () => {
    // A removed SQL/Lua/Haskell comment (or markdown horizontal rule) renders as a bare `--- `-prefixed line with no following `+++ ` line — it must not be misdetected as a second file's header.
    const lines: string[] = ['--- a/file.sql', '+++ b/file.sql', '@@ -1,6 +1,6 @@']
    for (let j = 0; j < 4; j++) lines.push(' context line')
    lines.push('-- removed comment line')
    lines.push('+kept line')
    // Pad past the 50-line passthrough threshold so compression actually runs.
    for (let j = 0; j < 50; j++) lines.push(' more context line')
    const out = compress(f, lines.join('\n'), argv)
    // A spurious split would report 2 files in the stat-only/large-diff path, or otherwise duplicate/mislabel the `file.sql` header.
    expect(out).not.toContain('large diff')
    expect(out.match(/--- a\/file\.sql/g)?.length ?? 0).toBe(1)
    expect(out).toContain('-- removed comment line')
  })
})

describe('DiffFilter stat-only view keeps the non-diff lines', () => {
  const f = new DiffFilter()
  const argv = ['diff', '-ru', 'a', 'b']
  // CAPTURE: `diff -ru a b` run with GNU diffutils 3.12 on 2026-09-07 over a synthetic tree (21 differing text files f1..f21, one file only in a, one only in b, one binary pair that differs, plus a sub/ directory holding one differing file and one file only in a). 22 file blocks, past the 20-file stat-only threshold. Three of the four non-diff lines lead the output; `Only in a/sub: ONLYSUB.txt` sits between the f9 and sub/g1 file blocks, so it arrives as a trailing line inside a file block rather than as a standalone block.
  const DIFF_RU_CAPTURE = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'tool_output', 'diffutils-3.12-ru-recursive-only-in.txt'),
    'utf8',
  )

  it('preserves every `Only in` / `Binary files` line verbatim while still compressing', () => {
    const out = compress(f, DIFF_RU_CAPTURE, argv)
    expect(out).toContain('stat-only view')
    // Must-not-drop list: these four lines each report a whole file that exists on only one side (or cannot be diffed at all), which no stat row carries.
    expect(out).toContain('Only in a: GONE_FROM_B.txt')
    expect(out).toContain('Only in b: NEW_IN_B.txt')
    expect(out).toContain('Binary files a/bin.dat and b/bin.dat differ')
    expect(out).toContain('Only in a/sub: ONLYSUB.txt')
    // In place, not gathered at the end: the sub/ notice precedes the sub/g1.txt stat row it was captured before.
    expect(out.indexOf('Only in a/sub: ONLYSUB.txt')).toBeLessThan(out.indexOf('a/sub/g1.txt'))
    // Paired ratio floor, so a "fix" that keeps the lines by disabling compression fails too.
    expect(out.length).toBeLessThan(DIFF_RU_CAPTURE.length * 0.4)
  })

  it('discloses the count when more non-diff lines arrive than the aggregate cap keeps', () => {
    // HAND-DERIVED: 21 file blocks (past the 20-file threshold) followed by 45 `Only in` lines, built here to exceed the 40-line aggregate cap. The `Only in <dir>: <name>` wording matches the captured fixture above.
    const parts: string[] = []
    for (let i = 0; i < 21; i++) {
      parts.push(`diff -ru a/file${i}.ts b/file${i}.ts`)
      parts.push(`--- a/file${i}.ts\t2024-01-01 00:00:00.000000000 +0000`)
      parts.push(`+++ b/file${i}.ts\t2024-01-01 00:00:01.000000000 +0000`)
      parts.push('@@ -1,3 +1,3 @@')
      parts.push(' context line')
      parts.push('-old line')
      parts.push('+new line')
    }
    for (let i = 0; i < 45; i++) parts.push(`Only in a: extra${i}.txt`)
    const out = compress(f, parts.join('\n'), argv)
    expect(out).toContain('Only in a: extra0.txt')
    expect(out).toContain('Only in a: extra39.txt')
    expect(out).not.toContain('Only in a: extra40.txt')
    expect(out).toContain('[token-goat: 5 more non-diff lines omitted]')
  })
})

describe('DiffFilter honors [bash_diff].max_hunks_per_file for the density cap (not hardcoded-disabled 0)', () => {
  // saveConfig does not create configPath()'s parent directory itself; make sure it exists before writing (same pattern as bash_runner.test.ts).
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })

  afterEach(() => {
    invalidateConfigCache()
    try {
      fs.unlinkSync(configPath())
    } catch {
      // ok — may not exist
    }
  })

  it('a low configured max_hunks_per_file drops low-density hunks with the density-cap message, which the hardcoded-disabled default never emits', () => {
    const cfg = defaultConfig()
    cfg.bash_diff.max_hunks_per_file = 2 // config.ts's validated floor is 1
    saveConfig(cfg)

    const f = new DiffFilter()
    const argv = ['diff', '-u', 'a.txt', 'b.txt']
    const lines: string[] = ['--- a/file.ts', '+++ b/file.ts']
    // Two high-density hunks (mostly +/- lines) ...
    for (let h = 0; h < 2; h++) {
      lines.push(`@@ -${h * 20 + 1},5 +${h * 20 + 1},5 @@`)
      lines.push(`-old dense line ${h}`)
      lines.push(`+new dense line ${h}`)
      lines.push(`-old dense line ${h}b`)
      lines.push(`+new dense line ${h}b`)
    }
    // ... and three low-density hunks (mostly unchanged context lines). Padded well past the 50-non-empty-line passthrough threshold so compression (and the density cap under test) actually runs.
    for (let h = 2; h < 5; h++) {
      lines.push(`@@ -${h * 20 + 1},20 +${h * 20 + 1},20 @@`)
      for (let j = 0; j < 19; j++) lines.push(' context line')
      lines.push(`-old sparse line ${h}`)
    }
    const out = compress(f, lines.join('\n'), argv)
    // With max_hunks_per_file=2 the density cap keeps only the 2 dense hunks and reports the 3 dropped low-density ones by this exact message — impossible to see at all when the cap is hardcoded to 0 (disabled).
    expect(out).toMatch(/\[\.\.\. 3 more hunks, avg density [\d.]+ — likely whitespace\/formatting\]/)
    expect(out).toContain('new dense line 0')
    expect(out).toContain('new dense line 1')
  })

  it('emits MORE than 3 hunks per file when max_hunks_per_file is configured above 3 (regression: a hardcoded stage-2 cap of 3 shadowed the config)', () => {
    const cfg = defaultConfig()
    cfg.bash_diff.max_hunks_per_file = 10 // above the former hardcoded cap of 3
    saveConfig(cfg)

    const f = new DiffFilter()
    const argv = ['diff', '-u', 'a.txt', 'b.txt']
    const lines: string[] = ['--- a/file.ts', '+++ b/file.ts']
    // Six dense hunks (all changed lines) — none should be dropped by the density cap (6 <= 10). Before the fix, stage 2 re-capped to 3. Padded past the 50-non-empty-line passthrough threshold so compression (and the cap under test) actually runs.
    for (let h = 0; h < 6; h++) {
      lines.push(`@@ -${h * 20 + 1},10 +${h * 20 + 1},10 @@`)
      for (let j = 0; j < 5; j++) {
        lines.push(`-old dense line ${h}-${j}`)
        lines.push(`+new dense line ${h}-${j}`)
      }
    }
    const out = compress(f, lines.join('\n'), argv)
    // All six hunks must survive — the single config-driven cap is 10.
    for (let h = 0; h < 6; h++) {
      expect(out).toContain(`new dense line ${h}-0`)
    }
    // And no "elided" second-stage message, since nothing was elided.
    expect(out).not.toMatch(/more hunks in this file elided/)
  })
})

// --------------------------------------------------------------------------- FfmpegFilter ---------------------------------------------------------------------------

describe('FfmpegFilter stdout and stderr together', () => {
  const f = new FfmpegFilter()
  const argv = ['ffmpeg', '-i', 'input.mp4', 'output.mp3']

  // Fixture provenance: HAND-DERIVED (ffprobe JSON and warning line written by hand from ffprobe's -of option; no ffprobe capture on this host).
  it('ffprobe JSON on stdout survives a warning on stderr', () => {
    const report = '{\n    "format": {\n        "filename": "input.mp4"\n    }\n}\n'
    const warn = '[mp3 @ 0x55d0] Estimating duration from bitrate, this may be inaccurate'
    const out = compress(f, report, ['ffprobe', '-of', 'json', 'input.mp4'], { stderr: warn })
    expect(out).toContain(warn)
    expect(out).toContain(report.trimEnd())
  })

  // Fixture provenance: HAND-DERIVED (ffprobe default-format section and stderr error written by hand; no ffprobe capture on this host).
  it('ffprobe default-format stdout is kept alongside a stderr error', () => {
    const report = '[FORMAT]\nfilename=input.mp4\n[/FORMAT]'
    const err = '[mov,mp4,m4a @ 0x1] error reading header'
    const out = compress(f, report, ['ffprobe', 'input.mp4'], { stderr: err })
    expect(out).toContain('filename=input.mp4')
    expect(out).toContain('error reading header')
  })

  // Fixture provenance: HAND-DERIVED (ffmpeg progress lines written by hand from the frame= layout; control row for the existing collapse).
  it('ffmpeg progress on stderr still collapses to the last frame line', () => {
    const err = [
      'frame=    0 fps=0.0 q=-0.0 size=       0kB time=00:00:00.50 bitrate=   0.0kbits/s',
      'frame=  120 fps=60 q=-0.0 size=     512kB time=00:00:02.00 bitrate=2097.2kbits/s',
      'frame= 2500 fps= 25 q=-0.0 Lsize=   12345kB time=00:01:23.45 bitrate=1234.5kbits/s',
      'video:0kB audio:12345kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 0.04%',
    ].join('\n')
    const out = compress(f, '', argv, { stderr: err })
    expect(out).not.toContain('frame=    0')
    expect(out).not.toContain('frame=  120')
    expect(out).toContain('frame= 2500')
  })

  // Fixture provenance: HAND-DERIVED (a muxed-MP4 header piped to "-" written by hand; ffmpeg writes media to stdout only for a pipe output).
  it('binary stdout is not shown when stderr has text', () => {
    const argvPipe = ['ffmpeg', '-i', 'input.mp4', '-f', 'mp4', '-']
    const stderr = 'frame= 2500 fps= 25 q=-0.0 Lsize=   12345kB'
    const out = f.apply('ftypmp42\u0001\u0002\u0018isom', stderr, 0, argvPipe).text
    expect(out).not.toContain('ftypmp42')
    expect(out).toContain('frame= 2500')
  })
})

describe('FfmpegFilter dispatch', () => {
  const f = new FfmpegFilter()

  it('matches ffmpeg', () => expect(f.matches(['ffmpeg', '-i', 'input.mp4', 'output.mp3'])).toBe(true))
  it('matches ffprobe', () => expect(f.matches(['ffprobe', 'video.mp4'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('FfmpegFilter compression', () => {
  const f = new FfmpegFilter()
  const argv = ['ffmpeg', '-i', 'input.mp4', 'output.mp3']

  it('strips ffmpeg build-noise preamble and preserves stream info', () => {
    const out = [
      'ffmpeg version 6.0 Copyright (c) 2000-2023 the FFmpeg developers',
      '  built with gcc 12.2.0 (GCC)',
      '  configuration: --prefix=/usr --enable-gpl --enable-libx264',
      '  libavutil      58.  2.100 / 58.  2.100',
      '  libavcodec     60.  3.100 / 60.  3.100',
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'input.mp4':",
      '  Duration: 00:01:23.45, start: 0.000000, bitrate: 1234 kb/s',
      '    Stream #0:0(und): Video: h264',
      "Output #0, mp3, to 'output.mp3':",
      '    Stream #0:1(und): Audio: mp3',
      'frame=    0 fps=0.0 q=-0.0 size=       0kB time=00:00:00.50 bitrate=   0.0kbits/s',
      'frame= 2500 fps= 25 q=-0.0 Lsize=   12345kB time=00:01:23.45 bitrate=1234.5kbits/s',
      'video:0kB audio:12345kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 0.04%',
    ].join('\n')
    const result = compress(f, out, argv)
    // Build noise should be suppressed
    expect(result).not.toContain('--prefix=/usr')
    // Stream/input/output info should survive
    expect(result).toMatch(/Stream|Input|Output|video:|audio:/)
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- BinaryInspectFilter ---------------------------------------------------------------------------

describe('BinaryInspectFilter dispatch', () => {
  const f = new BinaryInspectFilter()

  it('matches xxd', () => expect(f.matches(['xxd', 'file.bin'])).toBe(true))
  it('matches hexdump', () => expect(f.matches(['hexdump', '-C', 'file.bin'])).toBe(true))
  it('matches od', () => expect(f.matches(['od', '-An', '-tx1', 'file.bin'])).toBe(true))
  it('matches hd', () => expect(f.matches(['hd', 'file.bin'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('BinaryInspectFilter compression', () => {
  const f = new BinaryInspectFilter()
  const argv = ['xxd', 'file.bin']

  it('identifies PNG magic bytes in xxd output', () => {
    // PNG magic: 89 50 4e 47 0d 0a 1a 0a
    const out = '00000000: 8950 4e47 0d0a 1a0a 0000 000d 4948 4452  .PNG........IHDR'
    const result = compress(f, out, argv)
    expect(result.toLowerCase()).toMatch(/png|identified|magic|image/)
  })

  it('passes through short hex dump without throwing', () => {
    const out = [
      '00000000: 504b 0304 1400 0000 0800 2b5c 5756 f92a  PK........+\\WV.*',
      '00000010: e900 1c00 0000 0000 0000 0000 1600 0000  ................',
      '00000020: 7465 7374 2e74 7874 4c4f 4e47 4c49 5354  test.txtLONGLIST',
    ].join('\n')
    expect(() => compress(f, out, argv)).not.toThrow()
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- FileTypeFilter ---------------------------------------------------------------------------

describe('FileTypeFilter dispatch', () => {
  const f = new FileTypeFilter()

  it('matches file', () => expect(f.matches(['file', 'binary.bin'])).toBe(true))
  it('matches file with -b flag', () => expect(f.matches(['file', '-b', 'image.png'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('FileTypeFilter compression', () => {
  const f = new FileTypeFilter()
  const argv = ['file', '--mime-type', '*']

  it('passes through small file output (trailing whitespace stripped)', () => {
    const out = 'image.png: image/png\ndoc.pdf: application/pdf'
    expect(compress(f, out, argv)).toBe(out.trimEnd())
  })

  it('truncates large file output', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `file${i}.ts: text/plain; charset=utf-8`)
    const out = compress(f, lines.join('\n'), argv)
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })
})

// --------------------------------------------------------------------------- PsFilter ---------------------------------------------------------------------------

describe('PsFilter dispatch', () => {
  const f = new PsFilter()

  it('matches ps', () => expect(f.matches(['ps', 'aux'])).toBe(true))
  it('matches top', () => expect(f.matches(['top'])).toBe(true))
  it('matches pstree', () => expect(f.matches(['pstree'])).toBe(true))
  it('matches tasklist on Windows', () => expect(f.matches(['tasklist'])).toBe(true))
  it('does not match empty argv', () => expect(f.matches([])).toBe(false))
})

describe('PsFilter compression', () => {
  const f = new PsFilter()
  const argv = ['ps', 'aux']

  it('preserves column header and active processes in ps output', () => {
    const header = 'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND'
    const devProc = 'user     12345  2.5  3.0 512000 122880 pts/1  Sl+  10:00   5:00 node /home/user/project/node_modules/.bin/vitest'
    const lines = [header, devProc]
    const result = compress(f, lines.join('\n'), argv)
    expect(result).toContain('USER')
    expect(result).toContain('vitest')
  })

  it('suppresses idle low-resource processes from large ps output', () => {
    const header = 'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND'
    const idle = Array.from({ length: 30 }, (_, i) =>
      `user       ${100 + i}  0.0  0.1  12345  4096 ?        Ss   Jan01   0:00 /usr/lib/systemd/systemd-${i}`)
    const devProc = 'user     12345  2.5  3.0 512000 122880 pts/1  Sl+  10:00   5:00 node /home/user/project/node_modules/.bin/vitest'
    const lines = [header, ...idle, devProc]
    const out = compress(f, lines.join('\n'), argv)
    // dev process should be kept
    expect(out).toContain('vitest')
    // output should be smaller — idle processes dropped
    expect(out.split('\n').length).toBeLessThan(lines.length)
  })

  it('returns empty output for empty stdout', () => {
    expect(compress(f, '', argv)).toBe('')
  })
})

// --------------------------------------------------------------------------- PsFilter.detect — TUI detection ---------------------------------------------------------------------------

describe('PsFilter.detect', () => {
  it('detects ps output with PID header', () => {
    const out = 'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND'
    expect(PsFilter.detect(out)).toBe(true)
  })

  it('detects top output via "top -" prefix', () => {
    const out = 'top - 10:00:00 up 1 day\nTasks: 200 total'
    expect(PsFilter.detect(out)).toBe(true)
  })

  it('does not detect normal command output', () => {
    expect(PsFilter.detect('hello world')).toBe(false)
  })
})

// --------------------------------------------------------------------------- Registry — SHELL_FILE_FILTERS ordering and registration ---------------------------------------------------------------------------

describe('SHELL_FILE_FILTERS registry', () => {
  it('RgFilter precedes GrepFilter in SHELL_FILE_FILTERS', () => {
    const rgIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof RgFilter)
    const grepIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof GrepFilter)
    expect(rgIdx).toBeGreaterThanOrEqual(0)
    expect(grepIdx).toBeGreaterThan(rgIdx)
  })

  it('DiffFilter precedes LsFilter in SHELL_FILE_FILTERS', () => {
    const diffIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof DiffFilter)
    const lsIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof LsFilter)
    expect(diffIdx).toBeGreaterThanOrEqual(0)
    expect(lsIdx).toBeGreaterThan(diffIdx)
  })

  // EzaFilter must precede LsFilter: its matches() gate falls through to a plain `ls` (see EzaFilter.matches doc comment), so it needs first crack at claiming an aliased `ls --tree`/`ls --icons`/etc. invocation.
  it('EzaFilter precedes LsFilter in SHELL_FILE_FILTERS', () => {
    const ezaIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof EzaFilter)
    const lsIdx = SHELL_FILE_FILTERS.findIndex((f) => f instanceof LsFilter)
    expect(ezaIdx).toBeGreaterThanOrEqual(0)
    expect(lsIdx).toBeGreaterThan(ezaIdx)
  })

  it('all 20 filters are present in SHELL_FILE_FILTERS', () => {
    const classes = [
      GrepFilter, RgFilter, LsFilter, EzaFilter, TreeFilter,
      FdFilter, WcFilter, BatFilter, DeltaFilter, FzfFilter,
      LazyGitFilter, JqFilter, YqFilter, CurlFilter, RsyncFilter,
      DiffFilter, FfmpegFilter, BinaryInspectFilter, FileTypeFilter, PsFilter,
    ]
    for (const Cls of classes) {
      expect(SHELL_FILE_FILTERS.some((f) => f instanceof Cls)).toBe(true)
    }
    expect(SHELL_FILE_FILTERS).toHaveLength(20)
  })

  // RgFilter is registered before GrepFilter and also claims 'grep'/'rg', but its matches() now gates on context flags (-A/-B/-C/--context), so a plain grep/rg with no context flags falls through to GrepFilter's per-file match-count summarizer.
  it('selectFilter dispatches plain grep (no context flags) to GrepFilter', () => {
    expect(selectFilter(['grep', '-r', 'TODO', '.'])).toBeInstanceOf(GrepFilter)
  })

  it('selectFilter dispatches grep with a context flag to RgFilter', () => {
    expect(selectFilter(['grep', '-C', '3', 'TODO', '.'])).toBeInstanceOf(RgFilter)
  })

  it('selectFilter dispatches plain rg (no context flags) to GrepFilter', () => {
    expect(selectFilter(['rg', 'TODO'])).toBeInstanceOf(GrepFilter)
  })

  it('selectFilter dispatches rg with a context flag to RgFilter', () => {
    expect(selectFilter(['rg', '-C', '3', 'TODO'])).toBeInstanceOf(RgFilter)
  })

  it('selectFilter dispatches ls to LsFilter', () => {
    expect(selectFilter(['ls', '-la'])).toBeInstanceOf(LsFilter)
  })

  // Regression: EzaFilter's own 'ls' binary claim was unreachable dead code when LsFilter was registered first -- an `alias ls=eza` shell setup running `ls --tree` (token-goat only ever sees the literal "ls --tree" text, never the shell's alias resolution) was always routed to LsFilter's generic ls-format compressor instead of EzaFilter's tree-aware one.
  it('selectFilter dispatches ls --tree (aliased eza) to EzaFilter, not LsFilter', () => {
    expect(selectFilter(['ls', '--tree'])).toBeInstanceOf(EzaFilter)
  })

  // 'eza' is only claimed by EzaFilter (LsFilter no longer double-claims it), so a real `eza` invocation gets EzaFilter's tree/column-aware compression.
  it('selectFilter dispatches eza to EzaFilter, not LsFilter', () => {
    expect(selectFilter(['eza', '--long'])).toBeInstanceOf(EzaFilter)
  })

  it('selectFilter dispatches exa to EzaFilter (only EzaFilter claims exa)', () => {
    expect(selectFilter(['exa', '--long'])).toBeInstanceOf(EzaFilter)
  })

  it('selectFilter dispatches tree', () => {
    expect(selectFilter(['tree'])).toBeInstanceOf(TreeFilter)
  })

  it('selectFilter dispatches fd', () => {
    expect(selectFilter(['fd', '.ts'])).toBeInstanceOf(FdFilter)
  })

  it('selectFilter dispatches wc', () => {
    expect(selectFilter(['wc', '-l', 'file.txt'])).toBeInstanceOf(WcFilter)
  })

  it('selectFilter dispatches bat', () => {
    expect(selectFilter(['bat', 'file.ts'])).toBeInstanceOf(BatFilter)
  })

  it('selectFilter dispatches delta', () => {
    expect(selectFilter(['delta'])).toBeInstanceOf(DeltaFilter)
  })

  it('selectFilter dispatches fzf', () => {
    expect(selectFilter(['fzf'])).toBeInstanceOf(FzfFilter)
  })

  it('selectFilter dispatches lazygit', () => {
    expect(selectFilter(['lazygit'])).toBeInstanceOf(LazyGitFilter)
  })

  it('selectFilter dispatches jq', () => {
    expect(selectFilter(['jq', '.', 'data.json'])).toBeInstanceOf(JqFilter)
  })

  it('selectFilter dispatches yq', () => {
    expect(selectFilter(['yq', '.version', 'config.yaml'])).toBeInstanceOf(YqFilter)
  })

  it('selectFilter dispatches curl', () => {
    expect(selectFilter(['curl', 'https://example.com'])).toBeInstanceOf(CurlFilter)
  })

  it('selectFilter dispatches wget', () => {
    expect(selectFilter(['wget', 'https://example.com'])).toBeInstanceOf(CurlFilter)
  })

  it('selectFilter dispatches rsync', () => {
    expect(selectFilter(['rsync', '-avz', 'src/', 'dst/'])).toBeInstanceOf(RsyncFilter)
  })

  it('selectFilter dispatches diff', () => {
    expect(selectFilter(['diff', 'a.txt', 'b.txt'])).toBeInstanceOf(DiffFilter)
  })

  it('selectFilter dispatches ffmpeg', () => {
    expect(selectFilter(['ffmpeg', '-i', 'in.mp4', 'out.mp3'])).toBeInstanceOf(FfmpegFilter)
  })

  it('selectFilter dispatches xxd', () => {
    expect(selectFilter(['xxd', 'file.bin'])).toBeInstanceOf(BinaryInspectFilter)
  })

  it('selectFilter dispatches file', () => {
    expect(selectFilter(['file', 'binary'])).toBeInstanceOf(FileTypeFilter)
  })

  it('selectFilter dispatches ps', () => {
    expect(selectFilter(['ps', 'aux'])).toBeInstanceOf(PsFilter)
  })
})

// --------------------------------------------------------------------------- DiffFilter multi-file diffs under the shipping line cap ---------------------------------------------------------------------------

// The unified branch (_compressUnified) caps hunks per file but never measured its combined output against the line cap it ships into, and compressBody did not even accept the ctx argument the shipping path (base.ts::apply) passes -- so a diff whose per-file-capped form still exceeded 200 lines (the balanced profile's cap) was handed whole to the generic tail-truncation truncator, which keeps head/tail lines plus context around error-signal keyword matches. In a diff, survivors were chosen by which hunks happened to contain words like `error`/`failed` in ordinary source text, not by file identity, so the file list -- the one thing a diff reader needs first -- was what got dropped: a real 9-file, 319-line capture shipped as 57 lines carrying 1 of 9 `diff -ru` headers. The separate normal-format branch (non-unified `3c3`/`<`/`>` diffs) passed a fixed cap of 300 to compressTestOutput, above the 200-line shipping cap, so its own elision marker -- the thing that discloses how many lines were dropped -- was itself among the lines the outer truncation then cut, disclosing a smaller drop than the real one. The existing large-unified-diff test below (`compresses large unified diff across many files`) asserts only that the output got shorter than the input, which an over-collapsed or content-picked survivor set also satisfies, so it stays green under every mutation exercised here and never caught either defect. Every test above drives `filter.compress()` directly, which never passes a cap at all; these tests drive `compressOutput` (the dispatch.ts wrapper the CLI shipping path actually calls) so the cap under test is the one that ships.
describe('DiffFilter multi-file diffs under the shipping line cap', () => {
  const argvUnified = ['diff', '-ru', 'a', 'b']
  const argvNormal = ['diff', '-r', 'a', 'b']

  it('the capture is required: per-file hunk compression alone still exceeds the 200-line cap', () => {
    // Precondition, not the bug itself: without a maxLines in ctx the new cap-aware collapse never runs, so this is what the filter's own per-file compression alone produces. If a later hunk-cap change shrinks this below 200 lines, this goes red before the assertions below could go vacuous.
    const direct = new DiffFilter().compress(CAPTURE_DIFF_RU_9_FILES, '', 0, argvUnified)
    expect(direct.split('\n').length).toBeGreaterThan(200)
    for (const file of ['base', 'dispatch', 'git', 'go_test', 'helpers', 'linters', 'package_managers', 'pytest', 'shell_file']) {
      expect(direct).toContain(`diff -ru a/${file}.ts b/${file}.ts`)
    }
  })

  it('keeps every file header across a real 9-file diff under the balanced (200-line) cap', () => {
    const result = compressOutput(new DiffFilter(), CAPTURE_DIFF_RU_9_FILES, '', 0, argvUnified, {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    expect(result).toContain('collapsed to fit the line cap')
    // Must-not-drop list: file identity must survive the cap, unlike the old behavior where survivors were chosen by error-keyword content instead.
    for (const file of ['base', 'dispatch', 'git', 'go_test', 'helpers', 'linters', 'package_managers', 'pytest', 'shell_file']) {
      expect(result).toContain(`diff -ru a/${file}.ts b/${file}.ts`)
    }
  })

  it('a 3-file diff under the cap ships byte-identical through compressOutput (the collapse never fires)', () => {
    const parts: string[] = []
    for (let i = 0; i < 3; i++) {
      parts.push(`diff -ru a/small${i}.ts b/small${i}.ts`)
      parts.push(`--- a/small${i}.ts\t2024-01-01 00:00:00.000000000 +0000`)
      parts.push(`+++ b/small${i}.ts\t2024-01-01 00:00:01.000000000 +0000`)
      parts.push('@@ -1,3 +1,3 @@')
      parts.push(' context line')
      parts.push('-old line')
      parts.push('+new line')
      for (let j = 0; j < 15; j++) parts.push(' more context')
    }
    const diff = parts.join('\n')
    const f = new DiffFilter()
    const direct = f.compress(diff, '', 0, argvUnified)
    expect(direct.split('\n').length).toBeLessThanOrEqual(200)
    const capped = compressOutput(f, diff, '', 0, argvUnified, { compressionProfile: 'balanced' }).text
    expect(capped).toBe(direct)
  })

  it('normal-format (non-unified) diffs cap below the 200-line shipping limit and disclose the real drop', () => {
    const f = new DiffFilter()
    const direct = f.compress(CAPTURE_DIFF_R_NORMAL, '', 0, argvNormal)
    // Precondition: the capture reaches both compressTestOutput's own 300-ish ceiling and the 200-line shipping cap, so both branches under test fire.
    expect(direct.split('\n').length).toBeGreaterThan(300)

    const result = compressOutput(f, CAPTURE_DIFF_R_NORMAL, '', 0, argvNormal, {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')

    const markers = lines.filter((l) => l.includes('lines elided by token-goat'))
    expect(markers.length).toBe(1)
    const match = markers[0]!.match(/\.\.\. \[(\d+) lines elided by token-goat\]/)
    expect(match).not.toBeNull()
    const disclosed = Number(match![1])
    // Pin the disclosed count against the real drop: the combined (stdout+stderr, trailing-whitespace-stripped) input line count minus every line actually shown (all lines except the marker itself). Before the fix this under-reported by more than half (274 of 839 disclosed) because the elision marker from the first-stage truncateMiddle call was itself among the lines the outer 200-line cut then dropped.
    const combinedInputLines = combineStreams(CAPTURE_DIFF_R_NORMAL, '').split('\n').length
    const shownLines = lines.length - 1
    expect(disclosed).toBe(combinedInputLines - shownLines)
  })
})
