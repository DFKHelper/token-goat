// Batch D golden tests — git filter family. Faithfully ported from the Python suite (test_bash_compress_git.py and test_bash_compress_git_commit_push.py). These are the regression spec for the 7 filters in src/tool_filters/git.ts.

import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { configPath } from '../src/constants.js'
import {
  CAPTURE_NAME_ONLY_12,
  CAPTURE_NUMSTAT_12,
  CAPTURE_ONELINE_NAME_ONLY_8,
  CAPTURE_STAT_12,
} from './fixtures/git_log_real_captures.js'
import { CAPTURE_DIFF_9_FILES } from './fixtures/git_diff_real_captures.js'
import { compressOutput } from '../src/tool_filters/dispatch.js'
import {
  GIT_FILTERS,
  GitBlameFilter,
  GitCommitFilter,
  GitDiffFilter,
  GitFilter,
  GitLogFilter,
  GitPushFilter,
  GitStatusVerboseFilter,
  TOOL_FILTERS,
  selectFilter,
} from '../src/tool_filters/index.js'

// --------------------------------------------------------------------------- Helpers ---------------------------------------------------------------------------

function apply(
  filter: { apply: (a: string, b: string, c: number, d: string[]) => { text: string } },
  stdout: string,
  argv: string[],
  opts: { stderr?: string; exitCode?: number } = {},
): string {
  return filter.apply(stdout, opts.stderr ?? '', opts.exitCode ?? 0, argv).text
}

const gitLogFilter = new GitLogFilter()
const gitDiffFilter = new GitDiffFilter()
const gitStatusFilter = new GitStatusVerboseFilter()
const gitBlameFilter = new GitBlameFilter()
const gitCommitFilter = new GitCommitFilter()
const gitPushFilter = new GitPushFilter()
const _gitFilter = new GitFilter()

// --------------------------------------------------------------------------- GIT_FILTERS array ---------------------------------------------------------------------------

describe('GIT_FILTERS', () => {
  it('exports 7 filter entries', () => {
    expect(GIT_FILTERS).toHaveLength(7)
  })

  it('GitFilter (generic) is last in GIT_FILTERS', () => {
    expect(GIT_FILTERS[GIT_FILTERS.length - 1]?.name).toBe('git')
  })

  it('specific filters precede GitFilter', () => {
    const genericIdx = GIT_FILTERS.findIndex((f) => f.name === 'git')
    for (const f of GIT_FILTERS.slice(0, genericIdx)) {
      expect(f.name).not.toBe('git')
    }
  })

  it('all filters are registered in TOOL_FILTERS', () => {
    for (const f of GIT_FILTERS) {
      expect(TOOL_FILTERS).toContain(f)
    }
  })

  it('git filters appear after linter filters in TOOL_FILTERS', () => {
    const linterIdx = TOOL_FILTERS.findIndex((f) => f.name === 'tsc')
    const gitIdx = TOOL_FILTERS.findIndex((f) => f.name === 'git-log')
    expect(gitIdx).toBeGreaterThan(linterIdx)
  })
})

// --------------------------------------------------------------------------- GitLogFilter — dispatch ---------------------------------------------------------------------------

describe('GitLogFilter dispatch', () => {
  it('is registered for git log', () => {
    const f = selectFilter(['git', 'log'])
    expect(f?.name).toBe('git-log')
  })

  it('does not match other git subcommands', () => {
    const f = selectFilter(['git', 'status'])
    expect(f?.name).not.toBe('git-log')
  })

  it('does not match non-git commands', () => {
    expect(gitLogFilter.matches(['hg', 'log'])).toBe(false)
  })
})

// --------------------------------------------------------------------------- GitLogFilter — oneline format ---------------------------------------------------------------------------

function makeOneline(n: number): string {
  return Array.from({ length: n }, (_, i) => `abc${String(i).padStart(4, '0')}ef Short commit message ${i}`).join('\n')
}

describe('GitLogFilter oneline', () => {
  it('short oneline passthrough (≤50)', () => {
    const text = makeOneline(10)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline'])
    for (let i = 0; i < 10; i++) {
      expect(result).toContain(`Short commit message ${i}`)
    }
  })

  it('long oneline truncated to 50 with elided count', () => {
    const text = makeOneline(80)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline'])
    expect(result).toContain('+30 more commits')
    expect(result).toContain('abc0000ef')
    expect(result).not.toContain('abc0079ef')
  })

  it('oneline autodetected without flag (60 commits > cap of 50)', () => {
    const text = makeOneline(60)
    const result = apply(gitLogFilter, text, ['git', 'log'])
    expect(result).toContain('more commits')
  })

  it('49 oneline commits passthrough without truncation', () => {
    const text = makeOneline(49)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline'])
    expect(result).not.toContain('more commits')
    for (let i = 0; i < 49; i++) {
      expect(result).toContain(`Short commit message ${i}`)
    }
  })

  it('exactly 50 oneline commits passthrough', () => {
    const text = makeOneline(50)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline'])
    expect(result).not.toContain('more commits')
  })

  it('51 oneline commits triggers truncation', () => {
    const text = makeOneline(51)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline'])
    expect(result).toContain('+1 more commit]')
  })

  // Regression: `git log --graph --oneline` intersperses real commit lines (each prefixed with ASCII-art connectors like `* `/`| * `) with connector-only lines that carry no commit hash (e.g. `|\  `, `|/  `, from a merge). The old cap counted every non-empty line as a commit, so those connector-only lines inflated both the truncation point and the "+N more commits" tally past the real commit count.
  it('--graph --oneline: connector-only lines are not counted as commits', () => {
    const commitLines = Array.from(
      { length: 55 },
      (_, i) => `* abc${String(i).padStart(4, '0')}ef Short commit message ${i}`,
    )
    // Splice in graph connector-only lines (no commit hash) that a real merge produces.
    const lines = [...commitLines]
    lines.splice(10, 0, '|\\  ')
    lines.splice(30, 0, '|/  ')
    const text = lines.join('\n')

    const result = apply(gitLogFilter, text, ['git', 'log', '--graph', '--oneline'])
    // 55 real commits, cap 50 -> exactly 5 elided, not 7 (which the connector-line-inflated count would have reported).
    expect(result).toContain('+5 more commits')
    expect(result).not.toContain('+7 more commits')
  })
})

// --------------------------------------------------------------------------- GitLogFilter — --oneline combined with --stat/-p ---------------------------------------------------------------------------

function makeOnelineStat(n: number): string {
  const blocks = Array.from({ length: n }, (_, i) => {
    const hash = `abc${String(i).padStart(4, '0')}ef`
    return [
      `${hash} Commit subject ${i}`,
      ` src/module/file${i}.ts | 3 +++`,
      ' 1 file changed, 3 insertions(+)',
      '',
    ].join('\n')
  })
  return blocks.join('\n').replace(/\n$/, '')
}

describe('GitLogFilter --oneline --stat combo', () => {
  // Regression: --oneline combined with --stat interleaves each commit's one-line header with its own stat lines, so the isOneline branch used to cap by raw non-empty LINE count instead of commit count -- with ~20 real commits (well under the 50-commit cap) but ~80 raw lines (over the 50-LINE cap this branch used to apply), it wrongly elided commits that should have been shown in full.
  it('~20 commits: no bogus elision (commit count, not raw line count, drives the cap)', () => {
    const text = makeOnelineStat(20)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline', '--stat'])
    expect(result).not.toContain('more commits')
    for (let i = 0; i < 20; i++) {
      expect(result).toContain(`Commit subject ${i}`)
      expect(result).toContain(`file${i}.ts`)
    }
  })

  // 60 real commits, ~240 raw lines. The old line-based cap would report "+190 more commits" (240 - 50) -- wildly wrong for only 60 actual commits. The fixed commit-block-based cap must report exactly the 10 commits actually elided (60 - 50).
  it('60 commits: "+N more commits" reflects actual commit count, not raw stat-line count', () => {
    const text = makeOnelineStat(60)
    const result = apply(gitLogFilter, text, ['git', 'log', '--oneline', '--stat'])
    expect(result).toContain('+10 more commits')
    expect(result).toContain('Commit subject 0')
    expect(result).not.toContain('Commit subject 59')
  })
})

// --------------------------------------------------------------------------- GitLogFilter — full format ---------------------------------------------------------------------------

function makeFullCommits(n: number): string {
  const blocks: string[] = []
  for (let i = 0; i < n; i++) {
    blocks.push(
      `commit abc${String(i).padStart(4, '0')}ef1234567890\n` +
        `Author: Dev User <dev@example.com>\n` +
        `Date:   Mon Jan ${String(i + 1).padStart(2, '0')} 10:00:00 2025 +0000\n` +
        `\n` +
        `    Fix bug number ${i}\n`,
    )
  }
  return blocks.join('\n')
}

describe('GitLogFilter full format', () => {
  it('short log passthrough (≤10 commits)', () => {
    const text = makeFullCommits(5)
    const result = apply(gitLogFilter, text, ['git', 'log'])
    expect(result).toContain('Fix bug number 0')
    expect(result).toContain('Fix bug number 4')
  })

  it('long log (20 commits) collapsed to fewer lines', () => {
    const text = makeFullCommits(20)
    const result = apply(gitLogFilter, text, ['git', 'log'])
    const origNonEmpty = text.split('\n').filter((l) => l.trim()).length
    const resNonEmpty = result.split('\n').filter((l) => l.trim()).length
    expect(resNonEmpty).toBeLessThan(origNonEmpty)
    expect(result).toContain('abc0000ef')
  })

  it('merge commits preserved in collapsed output', () => {
    const block =
      'commit abcdef1234567890\n' +
      'Merge: aaa bbb\n' +
      'Author: User <u@e.com>\n' +
      'Date:   Mon Jan 01 10:00:00 2025 +0000\n\n    Merge branch feature\n'
    const text = Array.from({ length: 15 }, () => block).join('')
    const result = apply(gitLogFilter, text, ['git', 'log'])
    expect(result).toContain('Merge:')
  })
})

// --------------------------------------------------------------------------- GitLogFilter — patch format ---------------------------------------------------------------------------

function makePatchLog(nPatchLines: number): string {
  const diffLines = Array.from({ length: nPatchLines }, (_, i) => `+line ${i}`).join('\n')
  return (
    'commit abcdef1234567890\n' +
    'Author: User <u@e.com>\n' +
    'Date:   Mon Jan 01 10:00:00 2025 +0000\n\n    Big change\n\n' +
    'diff --git a/foo.py b/foo.py\n' +
    '--- a/foo.py\n+++ b/foo.py\n@@ -1,5 +1,5 @@\n' +
    diffLines
  )
}

describe('GitLogFilter patch format', () => {
  it('small patch (10 lines) passthrough', () => {
    const text = makePatchLog(10)
    const result = apply(gitLogFilter, text, ['git', 'log', '-p'])
    expect(result).not.toContain('omitted by token-goat')
  })

  it('a patch longer than the whole line budget is collapsed with an omission marker', () => {
    const text = makePatchLog(1500)
    const result = apply(gitLogFilter, text, ['git', 'log', '-p'])
    expect(result).toMatch(/patch:.*omitted by token-goat/)
  })
})

describe('GitLogFilter patch context under the line cap', () => {
  // HAND-DERIVED: `git log -p` prints a message body indented by four spaces and a patch context line as one space plus the source line, so a source line indented four spaces looks the same as a message line. Six commits with a long message and a patch whose context lines are indented source push the output past the 200-line balanced cap.
  const commit = (n: number, merge: boolean): string => {
    const msg = Array.from({ length: 15 }, (_, i) => `    message ${n} line ${i}`).join('\n')
    const ctx = Array.from({ length: 20 }, (_, i) => `     indented_context_${n}_${i}();`).join('\n')
    const diff = merge ? `diff --cc f${n}.ts\nindex 1,2..3\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@@ -1,5 -1,5 +1,5 @@@\n` : `diff --git a/f${n}.ts b/f${n}.ts\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1,5 +1,5 @@\n`
    return `commit ${String(n).repeat(8)}abcdef12\nAuthor: U <u@e.com>\nDate:   Mon Jan 01 10:00:00 2025 +0000\n\n    Subject ${n}\n\n${msg}\n\n${diff}${ctx}\n+added_${n}\n`
  }
  it.each([['plain', false], ['merge with a combined diff', true]])('keeps indented patch context of %s commits while folding message bodies', (_n, merge) => {
    const text = [1, 2, 3, 4, 5, 6].map((n) => commit(n, merge)).join('\n')
    const out = compressOutput(gitLogFilter, text, '', 0, ['git', 'log', '-p'], { compressionProfile: 'balanced' }).text
    for (const n of [1, 6]) {
      expect(out).toContain(`     indented_context_${n}_0();`)
      expect(out).toContain(`+added_${n}`)
    }
    expect(out).not.toContain('message 1 line 3')
  })
})

// --------------------------------------------------------------------------- GitLogFilter — stat format ---------------------------------------------------------------------------

function makeStatLog(nFiles: number): string {
  const statLines = Array.from({ length: nFiles }, (_, i) => ` src/file${i}.py | 5 +++++`).join('\n')
  return (
    'commit abcdef1234567890\n' +
    'Author: User <u@e.com>\n' +
    'Date:   Mon Jan 01 10:00:00 2025 +0000\n\n    Refactor many files\n\n' +
    statLines +
    `\n ${nFiles} files changed, ${nFiles * 5} insertions(+)`
  )
}

describe('GitLogFilter stat format', () => {
  it('small stat (5 files) passthrough', () => {
    const text = makeStatLog(5)
    const result = apply(gitLogFilter, text, ['git', 'log', '--stat'])
    expect(result).toContain('file0.py')
  })

  it('large stat (30 files) collapsed with omission marker', () => {
    const text = makeStatLog(30)
    const result = apply(gitLogFilter, text, ['git', 'log', '--stat'])
    expect(result).toContain('more stat lines omitted')
  })
})

// --------------------------------------------------------------------------- GitLogFilter — --name-only / --numstat / --stat=<width> ---------------------------------------------------------------------------

// Regression: `_compressGitLogEnhanced`'s isStat set named `--stat`, `--shortstat`, `--name-status` but not `--name-only` or `--numstat`, so both fell through to the full-format collapser (above 10 commits) or the oneline hash-only branch (at any commit count), which discard every line that is neither a commit header nor an indented subject -- a bare file path is neither, so every filename vanished. `--stat=<width>` (a variable-width stat header) also missed the set because it is stored in argv as a single `--stat=200` token, which `flags.has('--stat')` never matches.

describe('GitLogFilter --name-only / --numstat', () => {
  // CAPTURE: `git log --name-only -12 --no-color` in this repo (token-goat), 2026-09-17, git 2.x. 12 commits is deliberate: it sits above the `commits.length <= 10` full-format collapse threshold at which the router used to discard every path, while every other full-format fixture in this file uses 5. A path line here sits in the exact position a full-format log puts a body paragraph, so this pins that the router keys off the `--name-only` flag and not off the shape of the line.
  it('keeps every filename across a 12-commit --name-only log', () => {
    const result = apply(gitLogFilter, CAPTURE_NAME_ONLY_12, ['git', 'log', '--name-only', '-12', '--no-color'])
    expect(result).toContain('src/tool_filters/package_managers.ts')
    expect(result).toContain('tests/tool_filters_package_managers.test.ts')
    expect(result).toContain('src/tool_filters/pytest.ts')
    expect(result).toContain('src/tool_filters/git.ts')
    expect(result).toContain('src/xlsx_reader.ts')
    expect(result).toContain('src/transcript_extract.ts')
    expect(result).toContain('CHANGELOG.md')
    // Commit 1 and commit 12 (oldest kept commit) subjects, to prove the header survives too.
    expect(result).toContain("anchor the general deprecation regex to npm's own warning line")
    expect(result).toContain('index a Groovy generic method whose type-parameter list precedes its return type')
  })

  // CAPTURE: `git log --oneline --name-only -8 --no-color` in this repo, 2026-09-17, git 2.x. 8 commits sits below the 10-commit full-format threshold, so this pins that the SECOND dropper -- the oneline branch's hash-only filter -- was fixed independently of the first: fixture A alone cannot prove this, since it never enters the oneline branch at all.
  it('keeps every filename across an 8-commit --oneline --name-only log', () => {
    const result = apply(gitLogFilter, CAPTURE_ONELINE_NAME_ONLY_8, [
      'git',
      'log',
      '--oneline',
      '--name-only',
      '-8',
      '--no-color',
    ])
    expect(result).toContain('src/tool_filters/package_managers.ts')
    expect(result).toContain('tests/tool_filters_package_managers.test.ts')
    expect(result).toContain('src/tool_filters/pytest.ts')
    expect(result).toContain('src/docx_extract.ts')
    expect(result).not.toContain('more commits')
  })

  // CAPTURE: `git log --numstat -12 --no-color` in this repo, 2026-09-17, git 2.x. No binary-file line (`-\t-\tpath`) appeared in this capture, so only the real added/deleted numstat shape is asserted here.
  it('keeps real numstat lines (tab-separated added/deleted/path) across a 12-commit log', () => {
    const result = apply(gitLogFilter, CAPTURE_NUMSTAT_12, ['git', 'log', '--numstat', '-12', '--no-color'])
    expect(result).toContain('5\t18\tsrc/tool_filters/package_managers.ts')
    expect(result).toContain('7\t2\tsrc/tool_filters/git.ts')
  })

  // 12 commits, each with its own stat lines: above the full-format collapser's 10-commit threshold, so this proves `--stat=200` is routed to the stat compressor and not the full-format collapser, which would discard every stat line above that threshold.
  it('--stat=<width> is treated as a stat shape, not the full-format collapser', () => {
    const commits = Array.from({ length: 12 }, (_, i) =>
      `commit abc${String(i).padStart(4, '0')}ef1234567890\n` +
      `Author: Dev User <dev@example.com>\n` +
      `Date:   Mon Jan ${String(i + 1).padStart(2, '0')} 10:00:00 2025 +0000\n\n` +
      `    Refactor pass ${i}\n\n` +
      ` src/wide/commit${i}_file0.py | 5 +++++\n` +
      ` src/wide/commit${i}_file1.py | 5 +++++\n` +
      ` 2 files changed, 10 insertions(+)`,
    ).join('\n\n')
    const result = apply(gitLogFilter, commits, ['git', 'log', '--stat=200', '-12', '--no-color'])
    expect(result).toContain('src/wide/commit0_file0.py')
    expect(result).toContain('src/wide/commit11_file1.py')
  })
})

// --------------------------------------------------------------------------- GitLogFilter stat shapes under the shipping line cap ---------------------------------------------------------------------------

// `_compressGitLogCapped` (the shared body of --stat/--name-only/--numstat/--name-status/-p) caps only the stat/patch lines per commit and left the message body uncapped, so a repo with multi-paragraph commit bodies (this one) pushed a 12-commit stat-shaped log to 335-347 raw lines -- past the 200-line cap the `balanced` profile actually ships into -- and the generic tail-truncation cap then picked survivors by an error-keyword regex matching commit-message prose, not by git structure, dropping 39 of 43 file lines. Every existing stat/name-only/numstat test above drives the filter through the bare `apply` helper, whose default cap is `DEFAULT_MAX_LINES` (1000) -- never the 200 the shipping path (`compressOutput` at the `balanced` profile) actually passes, so none of them could have caught this. These tests drive `compressOutput` directly so the cap under test is the one the CLI ships.
describe('GitLogFilter stat shapes under the shipping line cap', () => {
  it('keeps every filename across a 12-commit --name-only log under the balanced (200-line) cap', () => {
    const result = compressOutput(gitLogFilter, CAPTURE_NAME_ONLY_12, '', 0, ['git', 'log', '--name-only', '-12', '--no-color'], {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    expect(result).toContain('src/tool_filters/package_managers.ts')
    expect(result).toContain('tests/tool_filters_package_managers.test.ts')
    expect(result).toContain('src/tool_filters/pytest.ts')
    expect(result).toContain('src/xlsx_reader.ts')
    expect(result).toContain('src/transcript_extract.ts')
    expect(result).toContain('src/languages/groovy.ts')
    const fileLineCount = lines.filter((ln) => /^[A-Za-z0-9_./-]+\.[A-Za-z0-9]+$/.test(ln)).length
    expect(fileLineCount).toBe(43)
  })

  it('keeps every numstat line across a 12-commit --numstat log under the balanced (200-line) cap', () => {
    const result = compressOutput(gitLogFilter, CAPTURE_NUMSTAT_12, '', 0, ['git', 'log', '--numstat', '-12', '--no-color'], {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    expect(result).toContain('5\t18\tsrc/tool_filters/package_managers.ts')
    expect(result).toContain('7\t2\tsrc/tool_filters/git.ts')
    const fileLineCount = lines.filter((ln) => /^\d+\t\d+\t\S+$/.test(ln)).length
    expect(fileLineCount).toBe(43)
  })

  it('keeps every stat line across a 12-commit --stat log under the balanced (200-line) cap', () => {
    const result = compressOutput(gitLogFilter, CAPTURE_STAT_12, '', 0, ['git', 'log', '--stat', '-12', '--no-color'], {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    expect(result).toContain('src/tool_filters/git.ts        |  9 +++++++--')
    expect(result).toContain('3 files changed, 52 insertions(+), 2 deletions(-)')
    // Commit 1 (newest) and commit 12 (oldest kept) subjects, so the summary header survives.
    expect(result).toContain('route --name-only, --numstat, and --stat=<width> logs as stat shapes')
    expect(result).toContain('keep a marker that follows a rejected kind word on the same line')
    // A real diffstat line is `<path> | <count> <+/->`; the synthesized commit-header detail line (`  author | date | "subject"`) also contains ` | ` and a `-` from the timezone offset (e.g. `-0500`), so this is anchored to the trailing `<digits><+/->` diffstat shape to avoid double-counting header lines as stat lines.
    const statLineCount = lines.filter((ln) => /^\s*\S+\s*\|\s*\d+\s*[+-]*$/.test(ln)).length
    expect(statLineCount).toBe(43)
  })

  // Mutating the message-line predicate from `/^ {4}/` to `/^ /` also eats stat lines (they start with a single leading space), so this test is the one that would go red on that mutation -- the name-only/numstat tests above would not, since those shapes have no leading-space lines.
  it('the --stat capture is required: a one-space predicate would eat stat lines too', () => {
    expect(CAPTURE_STAT_12.split('\n').some((ln) => /^ \S/.test(ln) && ln.includes(' | '))).toBe(true)
  })

  it('a stat log under the cap passes through unchanged (the collapse never fires)', () => {
    const text = makeStatLog(5)
    const uncapped = apply(gitLogFilter, text, ['git', 'log', '--stat'])
    const capped = compressOutput(gitLogFilter, text, '', 0, ['git', 'log', '--stat'], { compressionProfile: 'balanced' }).text
    expect(capped).toBe(uncapped)
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — dispatch ---------------------------------------------------------------------------

describe('GitDiffFilter dispatch', () => {
  it('is registered for git diff', () => {
    expect(selectFilter(['git', 'diff'])?.name).toBe('git-diff')
  })

  it('is registered for git show', () => {
    expect(selectFilter(['git', 'show'])?.name).toBe('git-diff')
  })

  it('does not match git log', () => {
    expect(selectFilter(['git', 'log'])?.name).not.toBe('git-diff')
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — binary files ---------------------------------------------------------------------------

describe('GitDiffFilter binary', () => {
  it('binary file collapsed to header + summary', () => {
    const text =
      'diff --git a/image.png b/image.png\n' +
      'index abc123..def456 100644\n' +
      'Binary files a/image.png and b/image.png differ\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('Binary files a/image.png and b/image.png differ')
    expect(result).toContain('diff --git a/image.png')
  })

  it('non-binary diff unchanged', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n' +
      '--- a/foo.py\n+++ b/foo.py\n@@ -1,3 +1,3 @@\n-old\n+new\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('-old')
    expect(result).toContain('+new')
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — large hunks ---------------------------------------------------------------------------

function makeLargeHunkDiff(nChanged: number): string {
  const hunkLines = Array.from({ length: nChanged }, (_, i) => `+line ${i}`).join('\n')
  return (
    'diff --git a/big.py b/big.py\n--- a/big.py\n+++ b/big.py\n@@ -1,100 +1,100 @@\n context\n' +
    hunkLines
  )
}

describe('GitDiffFilter large hunk', () => {
  it('small hunk (10 changed) passthrough', () => {
    const text = makeLargeHunkDiff(10)
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).not.toContain('omitted by token-goat')
  })

  it('large hunk (80 changed) truncated', () => {
    const text = makeLargeHunkDiff(80)
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('omitted by token-goat')
  })

  it('diff header lines preserved after large-hunk truncation', () => {
    const text = makeLargeHunkDiff(80)
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('diff --git a/big.py')
    expect(result).toContain('--- a/big.py')
    expect(result).toContain('+++ b/big.py')
  })

  // Regression: `git diff --cc` (combined diffs from a merge-commit conflict resolution) use a `diff --cc <path>` file-boundary line instead of `diff --git a/<path> b/<path>`. The file boundary regex used to only recognize `diff --git `, so combined diffs never got split into per-file blocks here at all -- the whole diff fell through as a single unprocessed block and large-hunk compression never applied, even for a single huge hunk.
  it('git diff --cc gets per-file compression (binary collapse) like a normal diff', () => {
    const text =
      'diff --cc image.png\n' +
      'index abc123,def456..0000000\n' +
      'Binary files a/image.png and b/image.png differ\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--cc', 'HEAD'])
    expect(result).toContain('diff --cc image.png')
    expect(result).toContain('Binary files a/image.png and b/image.png differ')
    // The `index` metadata line is dropped only when the block was recognized as a combined-diff file boundary and ran through binary collapse (header + binary-summary line only). Before the fix, `diff --cc` never matched the file-boundary regex, so the whole block (including this line) fell through unprocessed.
    expect(result).not.toContain('index abc123,def456..0000000')
  })

  // Regression: _GIT_DIFF_BINARY_RE only matched the plain two-filename binary message ("Binary files a/x and b/x differ"). Real `git diff --cc`/`git show --cc` binary-conflict output omits filenames entirely ("Binary files differ"), so that combined-diff form never matched and binary collapse never triggered for --cc binary conflicts.
  it('collapses a combined-diff (--cc) binary message that omits filenames', () => {
    const text =
      'diff --cc image.png\n' +
      'index abc123,def456..0000000\n' +
      'Binary files differ\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--cc', 'HEAD'])
    expect(result).toContain('diff --cc image.png')
    expect(result).toContain('Binary files differ')
    expect(result).not.toContain('index abc123,def456..0000000')
  })

  // Regression: real `git diff --cc`/`git show --cc` output for a text conflict uses a triple-`@` combined-diff hunk header (`@@@ -a,b -c,d +e,f @@@`), one extra `@` per merged parent -- not the plain-diff `@@ -a,b +c,d @@`. Confirmed against a real merge-commit combined diff (`git show --cc <merge-sha>`) during dogfooding: with only the file-boundary fix, a large conflict hunk still passed through byte-identical to the pre-fix output, because _GIT_DIFF_HUNK_RE never split it into hunks in the first place. Both the file-boundary AND the hunk-boundary regex need to recognize the combined-diff format for large-hunk truncation to actually engage on `--cc` output.
  it('git diff --cc: large combined-diff hunk (triple-@ header) gets truncated like a normal diff', () => {
    const changedLines = Array.from({ length: 80 }, (_, i) => `+line ${i}`).join('\n')
    const text =
      'diff --cc conflict.py\n' +
      'index abc123,def456..0000000\n' +
      '--- a/conflict.py\n+++ b/conflict.py\n@@@ -1,3 -1,3 +1,83 @@@\n  context\n' +
      changedLines
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--cc', 'HEAD'])
    expect(result).toContain('diff --cc conflict.py')
    expect(result).toContain('omitted by token-goat')
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — JSONL hunk (semantic summary) ---------------------------------------------------------------------------

function makeJsonlDiff(n: number): string {
  const record = { ts: '2026-01-01T00:00:00Z', entity: 'campaign', op: 'create', success: true }
  const added = Array.from({ length: n }, (_, i) => `+${JSON.stringify({ ...record, i })}`).join('\n')
  return (
    'diff --git a/audit.jsonl b/audit.jsonl\n--- a/audit.jsonl\n+++ b/audit.jsonl\n@@ -1,3 +1,100 @@\n existing_line\n' +
    added
  )
}

describe('GitDiffFilter JSONL hunk', () => {
  it('large JSONL hunk (100 records) gets semantic summary', () => {
    const diff = makeJsonlDiff(100)
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).toContain('repetitive JSON/JSONL block')
    expect(result).toContain('+100 JSON records added')
  })

  it('semantic summary includes sample lines', () => {
    const diff = makeJsonlDiff(100)
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).toMatch(/"ts":/)
  })

  it('semantic summary includes bash-output recall hint', () => {
    const diff = makeJsonlDiff(100)
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).toContain('bash-output')
  })

  it('small JSONL hunk (5 records) uses normal truncation (no semantic summary)', () => {
    const diff = makeJsonlDiff(5)
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).not.toContain('repetitive JSON/JSONL block')
  })

  it('diff header preserved in semantic summary', () => {
    const diff = makeJsonlDiff(100)
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).toContain('diff --git a/audit.jsonl')
  })

  it('regression: 611-line JSONL append compressed to <10% of original', () => {
    const record = {
      ts: '2026-06-08T22:46:10.327Z',
      run_id: 'local-1780958770327',
      platform: 'google_ads',
      entity_type: 'campaign',
      operation: 'create',
      resource_name: null,
      campaign_name: null,
      before: null,
      after: null,
      module: 'TestModule',
      success: true,
    }
    const added = Array.from({ length: 611 }, (_, i) => `+${JSON.stringify({ ...record, i })}`).join('\n')
    const diff =
      'diff --git a/memory/ads/mutation-audit-log.jsonl b/memory/ads/mutation-audit-log.jsonl\n' +
      '--- a/memory/ads/mutation-audit-log.jsonl\n' +
      '+++ b/memory/ads/mutation-audit-log.jsonl\n' +
      '@@ -2403,3 +2403,611 @@\n existing_record\n' +
      added
    const result = apply(gitDiffFilter, diff, ['git', 'diff'])
    expect(result).toContain('repetitive JSON/JSONL block')
    expect(result.length).toBeLessThan(diff.length * 0.1)
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — whitespace/EOL-only hunk collapse ---------------------------------------------------------------------------

describe('GitDiffFilter whitespace/EOL-only hunk collapse', () => {
  it('trailing-whitespace-only hunk collapses to a marker', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,3 +1,3 @@\n context\n-line one  \n+line one\n context\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
    expect(result).not.toContain('-line one')
    expect(result).not.toContain('+line one')
    // File header and hunk header are preserved even though the hunk body is elided.
    expect(result).toContain('diff --git a/foo.py')
    expect(result).toContain('@@ -1,3 +1,3 @@')
  })

  it('CRLF-vs-LF-only hunk collapses to a marker', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,2 +1,2 @@\n-line one\r\n+line one\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
    expect(result).not.toContain('-line one')
  })

  it('internal-whitespace-only hunk (reformatted spacing, identical stripped content) collapses', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,2 +1,2 @@\n-x = 1+2\n+x  =  1  +  2\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
  })

  it('mixed real+whitespace hunk does NOT collapse (passes through unmodified)', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,4 +1,4 @@\n context\n-line one  \n+line one\n-real change\n+different content\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).not.toContain('whitespace/EOL-only change, collapsed')
    expect(result).toContain('-line one  ')
    expect(result).toContain('+line one')
    expect(result).toContain('-real change')
    expect(result).toContain('+different content')
  })

  it('unrelated-content hunk does NOT collapse', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,2 +1,2 @@\n-old value\n+new value\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).not.toContain('whitespace/EOL-only change, collapsed')
    expect(result).toContain('-old value')
    expect(result).toContain('+new value')
  })

  it('unequal -/+ counts within a hunk does NOT collapse, even if all lines are whitespace-only individually', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,2 +1,3 @@\n context\n-line one  \n+line one\n+line two\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).not.toContain('whitespace/EOL-only change, collapsed')
    expect(result).toContain('-line one  ')
    expect(result).toContain('+line two')
  })

  it('multi-hunk file: whitespace-only hunk collapses while a mixed hunk in the same file does not', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,3 +1,3 @@\n context\n-line one  \n+line one\n context\n' +
      '@@ -50,2 +50,2 @@\n-old value\n+new value\n'
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
    expect(result).not.toContain('-line one')
    expect(result).toContain('-old value')
    expect(result).toContain('+new value')
  })

  it('collapses via the real selectFilter dispatch path (git diff), not just a directly-instantiated filter', () => {
    const text =
      'diff --git a/foo.py b/foo.py\n--- a/foo.py\n+++ b/foo.py\n' +
      '@@ -1,3 +1,3 @@\n context\n-line one  \n+line one\n context\n'
    const filter = selectFilter(['git', 'diff'])
    expect(filter?.name).toBe('git-diff')
    const result = apply(filter as typeof gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
    expect(result).not.toContain('-line one')
  })

  it('does not misfire on a large all-whitespace hunk that would otherwise hit large-hunk truncation', () => {
    const nPairs = 80
    const removed = Array.from({ length: nPairs }, (_, i) => `-line ${i}  `).join('\n')
    const added = Array.from({ length: nPairs }, (_, i) => `+line ${i}`).join('\n')
    const text =
      'diff --git a/big.py b/big.py\n--- a/big.py\n+++ b/big.py\n@@ -1,80 +1,80 @@\n context\n' +
      removed +
      '\n' +
      added
    const result = apply(gitDiffFilter, text, ['git', 'diff'])
    expect(result).toContain('whitespace/EOL-only change, collapsed')
    expect(result).not.toContain('omitted by token-goat')
  })
})

// --------------------------------------------------------------------------- GitDiffFilter — stat rollup ---------------------------------------------------------------------------

function makeStatDiff(nFiles: number): string {
  const statLines = Array.from(
    { length: nFiles },
    (_, i) => ` src/module/file${i}.py | ${i + 1} ${'+'.repeat(i + 1)}`,
  ).join('\n')
  const adds = Array.from({ length: nFiles }, (_, i) => i + 1).reduce((a, b) => a + b, 0)
  return statLines + `\n ${nFiles} files changed, ${adds} insertions(+)`
}

describe('GitDiffFilter stat rollup', () => {
  it('small stat (5 files) passthrough', () => {
    const text = makeStatDiff(5)
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('file0.py')
  })

  it('large stat (25 files) rolls up to directory summary', () => {
    const text = makeStatDiff(25)
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('src/ (25 files,')
    expect(result).not.toContain('file0.py')
  })

  it('large stat summary line always present', () => {
    const text = makeStatDiff(25)
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('files changed')
  })

  // PROVENANCE: CAPTURE. The three row spellings are real `git diff --stat` output, run on 2026-09-22 in a throwaway repository built for this: a binary file whose size changed (` b.bin    | Bin 3 -> 5 bytes`), a binary file whose size did not (` same.bin | Bin 2 -> 2 bytes`), and an ordinary text row (` t.txt    |   2 +-`) for contrast. Reading the `Bin` spelling off our own regex would have proved only that the regex agrees with itself -- and it did not agree with git, which is the defect: the pattern required a digit immediately after the bar, so every binary row failed it and went to otherLines. That bucket is excluded from the rollup threshold AND spliced ahead of the rollup, so binary rows both failed to count toward the file total and jumped above the summary they belong in.
  it('counts binary rows as files and rolls them up with the rest', () => {
    const lines = [
      ...Array.from({ length: 25 }, (_v, i) => ` src/file${i}.py | 2 +-`),
      ' src/b.bin    | Bin 3 -> 5 bytes',
      ' src/same.bin | Bin 2 -> 2 bytes',
      ' 27 files changed, 25 insertions(+), 25 deletions(-)',
    ].join('\n')
    const result = apply(gitDiffFilter, lines, ['git', 'diff', '--stat'])
    expect(result, 'binary rows must be counted, not hoisted above the rollup').toContain('src/ (27 files,')
    expect(result, 'a rolled-up binary row must not survive verbatim').not.toContain('b.bin')
    // A binary change has no line counts to attribute, so the totals must come from the 25 text rows alone (each ` 2 +-` is one add and one delete) rather than picking up the `-` in `3 -> 5`.
    expect(result).toContain('+25/-25')
    expect(result).toContain('files changed')
  })

  it('large stat with pathspec -- uses truncation not rollup', () => {
    const text = makeStatDiff(25)
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat', '--', 'src/'])
    expect(result).toContain('more files changed')
    expect(result).toContain('file0.py')
    expect(result).not.toContain('src/ (')
  })

  it('multi-directory rollup produces one line per top-level dir', () => {
    const lines = [
      ' alpha/a.py | 3 +++',
      ' alpha/b.py | 2 ++',
      ' beta/c.py | 5 +++++',
      ' beta/d.py | 1 +',
      ' gamma/e.py | 4 ++++',
    ]
    const repeated = Array.from({ length: 5 }, () => lines).flat()
    const summary = ' 25 files changed, 75 insertions(+)'
    const text = [...repeated, summary].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('alpha/ (')
    expect(result).toContain('beta/ (')
    expect(result).toContain('gamma/ (')
    expect(result).not.toContain('a.py')
  })

  it('root files (no slash) grouped under (root)', () => {
    const rootFiles = Array.from({ length: 25 }, (_, i) => ` file${i}.txt | 1 +`)
    const text = [...rootFiles, ' 25 files changed, 25 insertions(+)'].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('(root) (25 files,')
    expect(result).not.toContain('file0.txt')
  })

  // Regression: git's brace-compressed rename notation ("prefix/{old => new}/suffix") only had its stray leading "{" / trailing "}" stripped when the braces spanned the ENTIRE path column (no prefix or suffix outside them) -- the common real-world case of a prefix and/or suffix left the braces mid-string, so e.g. "src/{old => new}/file.py" resolved to "new}/file.py" and got rolled up under a garbage "new}/" directory instead of the correct "src/". The full two-path form ("old/path => new/path", no braces) already worked and must keep working.
  it('rename notation (brace-compressed and full two-path) rolls up under the correct new-path directory', () => {
    const bracedWithPrefixSuffix = Array.from(
      { length: 11 },
      (_, i) => ` src/{old => new}/file${i}.py | ${i + 1} ${'+'.repeat(i + 1)}`,
    )
    const bracedWholeTopDir = Array.from(
      { length: 10 },
      (_, i) => ` {old-root => new-root}/file${i}.py | ${i + 1} ${'+'.repeat(i + 1)}`,
    )
    const summary = ' 21 files changed, 231 insertions(+)'
    const text = [...bracedWithPrefixSuffix, ...bracedWholeTopDir, summary].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('src/ (11 files,')
    expect(result).toContain('new-root/ (10 files,')
    // Not corrupted into a garbage directory carrying a stray brace character.
    expect(result).not.toMatch(/new\}/)
    expect(result).not.toMatch(/\{old/)
  })

  it('full two-path rename notation (no braces) still rolls up under the new path directory', () => {
    const renamed = Array.from(
      { length: 21 },
      (_, i) => ` old/dir/file${i}.py => new/dir/file${i}.py | ${i + 1} ${'+'.repeat(i + 1)}`,
    )
    const summary = ' 21 files changed, 231 insertions(+)'
    const text = [...renamed, summary].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('new/ (21 files,')
    expect(result).not.toContain('old/')
  })

  // Regression: git's --stat bar-graph glyphs are WIDTH-SCALED once a file's true change count exceeds --stat-width -- the +/- ratio survives scaling but the absolute glyph count does not (e.g. a real 900/100 split can render as only 45 '+' / 5 '-' characters). Counting bar glyphs directly silently undercounted large diffs by up to ~20x; the fix recovers the true split from the line's numeric total column instead.
  it('recovers real insert/delete counts from a width-scaled stat bar instead of undercounting', () => {
    const smallFiles = Array.from({ length: 20 }, (_, i) => ` small/file${i}.py | 1 +`)
    const bigFile = ` big/file.ts | 1000 ${'+'.repeat(45)}${'-'.repeat(5)}`
    const summary = ' 21 files changed, 1020 insertions(+), 100 deletions(-)'
    const text = [...smallFiles, bigFile, summary].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat'])
    expect(result).toContain('big/ (1 file, +900/-100)')
    expect(result).toContain('small/ (20 files, +20/-0)')
  })

  it('pathspec truncation branch also recovers real counts instead of undercounting the scaled bar', () => {
    const headFiles = Array.from({ length: 10 }, (_, i) => ` src/head${i}.py | 1 +`)
    const elidedSmall = Array.from({ length: 14 }, (_, i) => ` src/mid${i}.py | 1 +`)
    const bigFile = ` src/big.ts | 1000 ${'+'.repeat(45)}${'-'.repeat(5)}`
    const summary = ' 25 files changed, 1029 insertions(+), 100 deletions(-)'
    const text = [...headFiles, ...elidedSmall, bigFile, summary].join('\n')
    const result = apply(gitDiffFilter, text, ['git', 'diff', '--stat', '--', 'src/'])
    expect(result).toContain('+15 more files changed, +914 -100 lines')
  })
})

// --------------------------------------------------------------------------- GitDiffFilter multi-file diffs under the shipping line cap ---------------------------------------------------------------------------

// _compressGitDiffBody compressed per hunk and per file but never measured its own output against the line cap it ships into: any diff whose per-hunk-compressed form still exceeded 200 lines (the `balanced` profile's cap) was handed whole to the generic tail-truncation truncator, which keeps 10 head + 10 tail lines plus context around error-signal keyword matches -- in a diff, survivors were chosen by which hunks happened to contain words like `Error`/`failed`, so the file list, the one thing a diff reader needs first, was what got dropped. A real 9-file, 346-line capture from this repo shipped as 58 lines carrying 1 of 9 `diff --git` headers. Every existing diff test above drives the bare `apply` helper, whose default cap is 1000, never the 200 the shipping path (`compressOutput` at the `balanced` profile) actually passes, so none of them could have caught this. These tests drive `compressOutput` directly so the cap under test is the one the CLI ships. Loop-37's `makeMultiHunkDiff(60)` fallback-parity fixture above collapses to ~43 lines after per-hunk capping and would stay green under a reverted fix, so it is not a substitute for the capture-based assertions here.
describe('GitDiffFilter multi-file diffs under the shipping line cap', () => {
  it('the capture is required: per-hunk compression alone still exceeds the 200-line cap', () => {
    // Precondition, not the bug itself: without a maxLines in ctx the new cap-aware reducer never runs, so this is what the filter's own per-hunk compression alone produces. If a later hunk-cap change shrinks that below 200 lines, this goes red before the assertions below could go vacuous.
    const direct = gitDiffFilter.compress(CAPTURE_DIFF_9_FILES, '', 0, ['git', 'diff', '--no-color'])
    expect(direct.split('\n').length).toBeGreaterThan(200)
  })

  it('keeps every file header across a real 9-file diff under the balanced (200-line) cap', () => {
    const result = compressOutput(gitDiffFilter, CAPTURE_DIFF_9_FILES, '', 0, ['git', 'diff', '--no-color'], {
      compressionProfile: 'balanced',
    }).text
    const lines = result.split('\n')
    expect(lines.length).toBeLessThanOrEqual(200)
    expect(result).not.toContain('lines omitted ---')
    expect(result).toContain('collapsed to fit the line cap')
    for (const file of [
      'diff --git a/CHANGELOG.md b/CHANGELOG.md',
      'diff --git a/src/doc_embed_extract.ts b/src/doc_embed_extract.ts',
      'diff --git a/src/embed_fingerprint.ts b/src/embed_fingerprint.ts',
      'diff --git a/src/tool_filters/cloud.ts b/src/tool_filters/cloud.ts',
      'diff --git a/src/tool_filters/containers.ts b/src/tool_filters/containers.ts',
      'diff --git a/src/tool_filters/git.ts b/src/tool_filters/git.ts',
      'diff --git a/tests/tool_filters_cloud.test.ts b/tests/tool_filters_cloud.test.ts',
      'diff --git a/tests/tool_filters_containers.test.ts b/tests/tool_filters_containers.test.ts',
      'diff --git a/tests/tool_filters_git.test.ts b/tests/tool_filters_git.test.ts',
    ]) {
      expect(result).toContain(file)
    }
    // A content line from the first file's hunk must survive verbatim, not just its header -- reverting the "keep earlier files whole" ordering (collapsing every file, including the first) would leave the headers intact while dropping this.
    expect(result).toContain(
      "+- **The PDF, Word, PowerPoint and Excel readers no longer load on every hook call**: a hook fires before every tool call and parses the whole eagerly reachable half of its bundle before running any of it, and the four document readers (pdfjs, the OOXML and zip machinery, the spreadsheet reader) were reachable from the indexer's document bridge even though the predicate that decides whether a file is one of those formats only looks at its extension. They are now imported where they are used, which takes 69 KB off what every hook call has to parse.",
    )
  })

  it('a small diff under the cap ships byte-identical through compressOutput (the collapse never fires)', () => {
    // HAND-DERIVED: a synthetic 3-file diff, well under 200 lines, so this pins that an under-cap diff is untouched by the new reducer.
    const diff = [
      'diff --git a/a.py b/a.py',
      'index aaa1111..aaa2222 100644',
      '--- a/a.py',
      '+++ b/a.py',
      '@@ -1,2 +1,2 @@',
      '-old a',
      '+new a',
      'diff --git a/b.py b/b.py',
      'index bbb1111..bbb2222 100644',
      '--- a/b.py',
      '+++ b/b.py',
      '@@ -1,2 +1,2 @@',
      '-old b',
      '+new b',
      'diff --git a/c.py b/c.py',
      'index ccc1111..ccc2222 100644',
      '--- a/c.py',
      '+++ b/c.py',
      '@@ -1,2 +1,2 @@',
      '-old c',
      '+new c',
    ].join('\n')
    const uncapped = apply(gitDiffFilter, diff, ['git', 'diff', '--no-color'])
    const capped = compressOutput(gitDiffFilter, diff, '', 0, ['git', 'diff', '--no-color'], { compressionProfile: 'balanced' }).text
    expect(capped).toBe(uncapped)
  })
})

// --------------------------------------------------------------------------- GitStatusVerboseFilter — dispatch ---------------------------------------------------------------------------

describe('GitStatusVerboseFilter dispatch', () => {
  it('is registered for git status', () => {
    expect(selectFilter(['git', 'status'])?.name).toBe('git-status')
  })
})

// --------------------------------------------------------------------------- GitStatusVerboseFilter — short format passthrough ---------------------------------------------------------------------------

describe('GitStatusVerboseFilter short format', () => {
  it('short/porcelain format passes through unchanged', () => {
    const text = 'M  src/foo.py\n?? src/bar.py\nD  src/old.py\n'
    const result = apply(gitStatusFilter, text, ['git', 'status'])
    expect(result).toContain('src/foo.py')
    expect(result).toContain('src/bar.py')
    expect(result).toContain('src/old.py')
  })
})

// --------------------------------------------------------------------------- GitStatusVerboseFilter — verbose format compression ---------------------------------------------------------------------------

describe('GitStatusVerboseFilter verbose format', () => {
  // CAPTURE: real `git status` output from a real scratch repo on this machine (git's own long format, one tracked file modified plus untracked files), pasted verbatim.
  it('keeps the literal file lines on a small change set, strips only advice and the trailer', () => {
    const text =
      'On branch master\n' +
      'Changes not staged for commit:\n' +
      '  (use "git add <file>..." to update what will be committed)\n' +
      '  (use "git restore <file>..." to discard changes in working directory)\n' +
      '\tmodified:   tracked.ts\n\n' +
      'Untracked files:\n' +
      '  (use "git add <file>..." to include in what will be committed)\n' +
      '\treal_git_status.txt\n' +
      '\ts3.sh\n' +
      '\tuntracked1.txt\n' +
      '\tuntracked2.txt\n\n' +
      'no changes added to commit (use "git add" and/or "git commit -a")\n'
    const result = apply(gitStatusFilter, text, ['git', 'status'])
    // must-not-drop: the actual paths are the entire point of running `git status` on a small tree
    expect(result).toContain('modified:   tracked.ts')
    expect(result).toContain('real_git_status.txt')
    expect(result).toContain('s3.sh')
    expect(result).toContain('untracked1.txt')
    expect(result).toContain('untracked2.txt')
    expect(result).not.toContain('use "git add')
    expect(result).not.toContain('use "git restore')
    expect(result).not.toContain('no changes added to commit')
  })

  it('nothing to commit line preserved (clean tree)', () => {
    const text = 'On branch main\nnothing to commit, working tree clean\n'
    const result = apply(gitStatusFilter, text, ['git', 'status'])
    expect(result).toContain('nothing to commit, working tree clean')
    expect(result).toContain('On branch main')
  })

  // HAND-DERIVED: 3 files is well under `_DIFF_STAT_DIR_ROLLUP_THRESHOLD` (20, shared with `_compressGitDiffStat`'s directory-rollup gate), so the literal paths must survive -- a small untracked list is exactly the case that names the files, not just their count.
  it('small untracked list (3 files) keeps the literal paths', () => {
    const files = Array.from({ length: 3 }, (_, i) => `\t    new_file_${i}.py`).join('\n')
    const text =
      'On branch main\n' +
      'Untracked files:\n' +
      '  (use "git add <file>..." to include in what will be committed)\n' +
      files +
      '\n'
    const result = apply(gitStatusFilter, text, ['git', 'status'])
    expect(result).toContain('new_file_0.py')
    expect(result).toContain('new_file_1.py')
    expect(result).toContain('new_file_2.py')
  })

  // HAND-DERIVED: 25 files exceeds the same 20-file threshold, so this is the case the collapse-to-count path exists for.
  it('large untracked list (25 files) grouped to count', () => {
    const files = Array.from({ length: 25 }, (_, i) => `\tnew_file_${i}.py`).join('\n')
    const text =
      'On branch main\n' +
      'Untracked files:\n' +
      '  (use "git add <file>..." to include in what will be committed)\n' +
      files +
      '\n'
    const result = apply(gitStatusFilter, text, ['git', 'status'])
    expect(result).toContain('25 untracked')
    expect(result).not.toContain('new_file_0.py')
    expect(result).not.toContain('new_file_24.py')
  })
})

// --------------------------------------------------------------------------- GitBlameFilter — dispatch ---------------------------------------------------------------------------

describe('GitBlameFilter dispatch', () => {
  it('is registered for git blame', () => {
    expect(selectFilter(['git', 'blame'])?.name).toBe('git-blame')
  })

  it('does not match git log', () => {
    expect(selectFilter(['git', 'log'])?.name).not.toBe('git-blame')
  })
})

// --------------------------------------------------------------------------- GitBlameFilter — annotated format ---------------------------------------------------------------------------

function makeAnnotated(commit: string, author: string, nLines: number): string {
  return Array.from(
    { length: nLines },
    (_, i) =>
      `${commit} (Author Name ${author} 2025-01-01 10:00:00 +0000 ${i + 1})    def function_${i}(): pass`,
  ).join('\n')
}

describe('GitBlameFilter annotated', () => {
  it('single-commit run collapsed', () => {
    const text = makeAnnotated('^abc1234', 'Alice', 20)
    const result = apply(gitBlameFilter, text, ['git', 'blame'])
    expect(result).toContain('more lines by')
    expect(result.split('\n').filter((l) => l.trim()).length).toBeLessThan(20)
  })

  it('multiple authors all represented', () => {
    const alice = makeAnnotated('^abc1234', 'Alice', 10)
    const bob = makeAnnotated('^def5678', 'Bob', 10)
    const result = apply(gitBlameFilter, alice + '\n' + bob, ['git', 'blame'])
    expect(result).toContain('abc1234')
    expect(result).toContain('def5678')
  })

  it('short blame (single line per commit) passes through', () => {
    const text =
      '^abc1234 (Alice 2025-01-01 10:00:00 +0000  1)    line1\n' +
      '^def5678 (Bob   2025-01-02 10:00:00 +0000  2)    line2\n' +
      '^ghi9012 (Carol 2025-01-03 10:00:00 +0000  3)    line3\n'
    const result = apply(gitBlameFilter, text, ['git', 'blame'])
    expect(result).toContain('abc1234')
    expect(result).toContain('def5678')
    expect(result).toContain('ghi9012')
  })
})

// --------------------------------------------------------------------------- GitBlameFilter — porcelain format ---------------------------------------------------------------------------

function makePorcelain(commit: string, author: string, nLines: number): string {
  const fullHash = (commit.repeat(Math.ceil(40 / commit.length))).slice(0, 40)
  const rows: string[] = []
  for (let i = 0; i < nLines; i++) {
    rows.push(
      `${fullHash} ${i + 1} ${i + 1}`,
      `author ${author}`,
      'author-mail <dev@example.com>',
      'author-time 1700000000',
      'author-tz +0000',
      'committer A. Name',
      'committer-mail <c@example.com>',
      'committer-time 1700000000',
      'committer-tz +0000',
      `summary Fix something ${i}`,
      'filename src/module.py',
      `\tcode line ${i}`,
    )
  }
  return rows.join('\n')
}

describe('GitBlameFilter porcelain', () => {
  it('porcelain run collapsed to fewer lines', () => {
    const text = makePorcelain('abcdef12', 'Dev Name', 5)
    const result = apply(gitBlameFilter, text, ['git', 'blame', '--porcelain'])
    expect(result.split('\n').length).toBeLessThan(text.split('\n').length)
  })

  it('names the author on a collapsed run of a commit whose metadata appeared earlier in the output', () => {
    // FORMAT-DERIVED from git-blame(1) "The Porcelain Format" (https://git-scm.com/docs/git-blame#_the_porcelain_format): the author/committer/summary/filename block follows a commit's header only the first time that commit appears; every later header for the same commit is bare (`<sha> <orig> <final> [<group-size>]`, then the tab-prefixed content line), and the 2nd..Nth lines of a group carry a 3-field header. Shape confirmed against a CAPTURE of `git blame --porcelain src/hooks_edit.ts` in this repo (a 6-line second-appearance group with no metadata). Author names and hashes here are synthetic.
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    const text = [
      `${a} 1 1 1`,
      'author Alice Example',
      'author-mail <alice@example.com>',
      'author-time 1700000000',
      'author-tz +0000',
      'committer Alice Example',
      'committer-mail <alice@example.com>',
      'committer-time 1700000000',
      'committer-tz +0000',
      'summary first commit',
      'filename src/module.py',
      '\tline one',
      `${b} 2 2 1`,
      'author Bob Example',
      'author-mail <bob@example.com>',
      'author-time 1700000100',
      'author-tz +0000',
      'committer Bob Example',
      'committer-mail <bob@example.com>',
      'committer-time 1700000100',
      'committer-tz +0000',
      'summary second commit',
      'previous ' + a + ' src/module.py',
      'filename src/module.py',
      '\tline two',
      `${a} 2 3 3`,
      '\tline three',
      `${a} 3 4`,
      '\tline four',
      `${a} 4 5`,
      '\tline five',
    ].join('\n')
    const result = apply(gitBlameFilter, text, ['git', 'blame', '--porcelain'])
    expect(result).toContain(`[token-goat: 2 more lines by Alice Example (${a.slice(0, 8)})]`)
    expect(result).not.toContain('by null')
    expect(result).not.toContain('by Bob Example')
  })
})

// --------------------------------------------------------------------------- GitFilter — generic fallback dispatch ---------------------------------------------------------------------------

describe('GitFilter fallback', () => {
  it('git fetch routes to generic git filter', () => {
    expect(selectFilter(['git', 'fetch'])?.name).toBe('git')
  })

  it('git push routes to git-push filter (not generic)', () => {
    expect(selectFilter(['git', 'push'])?.name).toBe('git-push')
  })

  it('git ls-files routes to generic git filter', () => {
    expect(selectFilter(['git', 'ls-files'])?.name).toBe('git')
  })

  it('git rev-parse routes to generic git filter', () => {
    expect(selectFilter(['git', 'rev-parse', 'HEAD'])?.name).toBe('git')
  })

  it('git grep routes to the grep filter, not the generic git catch-all', () => {
    expect(selectFilter(['git', 'grep', 'TODO'])?.name).toBe('grep')
  })

  // Regression: --git-dir/--work-tree taking a SEPARATE next-token value (valid git syntax, e.g. `git --git-dir /repo/.git fetch origin`) must not leak that path token into positionals[0] and shift the real subcommand out of position -- or GitFilter.compress() mistakes the path for the subcommand and skips the remote-progress-line dedup entirely.
  it('drops remote: progress lines for git fetch even with a separate-token --git-dir before the subcommand', () => {
    const stdout = [
      'remote: Counting objects: 100, done.',
      'remote: Compressing objects: 100% (50/50), done.',
      'From https://example.com/repo',
      '   1234567..89abcde  main       -> origin/main',
    ].join('\n')
    const out = apply(_gitFilter, stdout, ['git', '--git-dir', '/repo/.git', 'fetch', 'origin'])
    expect(out).not.toContain('remote: Counting objects')
    expect(out).not.toContain('remote: Compressing objects')
    expect(out).toContain('89abcde')
  })
})

// --------------------------------------------------------------------------- GitCommitFilter — dispatch ---------------------------------------------------------------------------

describe('GitCommitFilter dispatch', () => {
  it('is registered before generic GitFilter', () => {
    expect(selectFilter(['git', 'commit', '-m', 'msg'])?.name).toBe('git-commit')
  })

  it('does not match git push', () => {
    expect(selectFilter(['git', 'push'])?.name).not.toBe('git-commit')
  })

  it('does not match non-git commands', () => {
    expect(gitCommitFilter.matches(['hg', 'commit'])).toBe(false)
  })

  it('does not match git log', () => {
    expect(gitCommitFilter.matches(['git', 'log'])).toBe(false)
  })

  it('matches git commit --amend', () => {
    expect(gitCommitFilter.matches(['git', 'commit', '--amend'])).toBe(true)
  })

  it('matches git commit --fixup=abc', () => {
    expect(gitCommitFilter.matches(['git', 'commit', '--fixup=abc'])).toBe(true)
  })

  // Regression: a word inside a -m/--message value that happens to equal another filter's subcommand keyword (e.g. "log", "push") must not hijack dispatch away from git-commit -- the tokenizer must skip the value token of value-taking git flags entirely, not scan it for subcommand-looking words.
  it('routes to git-commit, not git-log, when the message value is the word "log"', () => {
    expect(selectFilter(['git', 'commit', '-m', 'log'])?.name).toBe('git-commit')
  })

  it('routes to git-commit, not git-push, when the message contains the word "push"', () => {
    expect(selectFilter(['git', 'commit', '-m', 'please push this and rebase later'])?.name).toBe('git-commit')
  })

  it('routes to git-commit when --message contains a subcommand-looking word', () => {
    expect(selectFilter(['git', 'commit', '--message', 'push and rebase'])?.name).toBe('git-commit')
  })
})

// --------------------------------------------------------------------------- GitCommitFilter — lefthook compression ---------------------------------------------------------------------------

const _LEFTHOOK_COMMIT_OUTPUT =
  '╭─────────────────────╮\n' +
  '│ 🥊 lefthook  v2.1.8  hook:  pre-commit │\n' +
  '╰─────────────────────╯\n' +
  '┃  lint ❯\n' +
  'All checks passed!\n' +
  '┃  wal-guard ❯\n' +
  'bringing up nodes...\n' +
  '....\n' +
  '4 passed in 4.58s\n' +
  '  ────────────────────────────────────\n' +
  'summary: (done in 5.37 seconds)\n' +
  '✔️ lint (0.11 seconds)\n' +
  '✔️ wal-guard (5.21 seconds)\n' +
  '[main d112339] feat(bash-cache): normalize command strings\n' +
  ' 2 files changed, 238 insertions(+), 1 deletion(-)'

describe('GitCommitFilter lefthook passing', () => {
  it('lefthook passing compressed to single non-empty line', () => {
    const result = apply(gitCommitFilter, _LEFTHOOK_COMMIT_OUTPUT, ['git', 'commit', '-m', 'msg'])
    const lines = result.split('\n').filter((l) => l.trim())
    expect(lines).toHaveLength(1)
  })

  it('contains hook checkmarks for all hooks', () => {
    const result = apply(gitCommitFilter, _LEFTHOOK_COMMIT_OUTPUT, ['git', 'commit', '-m', 'msg'])
    expect(result).toContain('lint')
    expect(result).toContain('wal-guard')
    expect(result).toContain('✔')
  })

  it('contains commit ref', () => {
    const result = apply(gitCommitFilter, _LEFTHOOK_COMMIT_OUTPUT, ['git', 'commit', '-m', 'msg'])
    expect(result).toContain('d112339')
    expect(result).toContain('feat(bash-cache)')
  })

  it('contains files changed stat', () => {
    const result = apply(gitCommitFilter, _LEFTHOOK_COMMIT_OUTPUT, ['git', 'commit', '-m', 'msg'])
    expect(result).toContain('2 files changed')
  })

  it('result much shorter than input', () => {
    const result = apply(gitCommitFilter, _LEFTHOOK_COMMIT_OUTPUT, ['git', 'commit', '-m', 'msg'])
    expect(result.length).toBeLessThan(_LEFTHOOK_COMMIT_OUTPUT.length / 2)
  })
})

describe('GitCommitFilter lefthook failing', () => {
  it('failing hook preserves error output', () => {
    const failingOutput =
      '╭─────────────────────╮\n' +
      '│ 🥊 lefthook  v2.1.8  hook:  pre-commit │\n' +
      '╰─────────────────────╯\n' +
      '┃  lint ❯\n' +
      'error: some lint error on line 42\n' +
      '  ────────────────────────────────────\n' +
      'summary: (done in 1.23 seconds)\n' +
      '✖ lint (1.20 seconds)\n' +
      '✔️ wal-guard (0.03 seconds)'
    const result = apply(gitCommitFilter, failingOutput, ['git', 'commit', '-m', 'msg'])
    expect(result).toContain('lint error on line 42')
  })
})

describe('GitCommitFilter no lefthook', () => {
  it('simple commit output passes through', () => {
    const simple = '[main d112339] feat: simple commit\n 1 file changed, 5 insertions(+)'
    const result = apply(gitCommitFilter, simple, ['git', 'commit', '-m', 'msg'])
    expect(result).toContain('d112339')
    expect(result).toContain('1 file changed')
  })
})

describe('GitCommitFilter amend with lefthook', () => {
  it('amend commit with lefthook compressed to one line', () => {
    const output =
      '╭─────────────────────╮\n' +
      '│ 🥊 lefthook  v2.1.8  hook:  pre-commit │\n' +
      '╰─────────────────────╯\n' +
      '┃  lint ❯\n' +
      'All checks passed!\n' +
      '  ────────────────────────────────────\n' +
      'summary: (done in 0.5 seconds)\n' +
      '✔️ lint (0.45 seconds)\n' +
      '[main d112339] feat: updated\n' +
      ' 1 file changed, 2 insertions(+)'
    const result = apply(gitCommitFilter, output, ['git', 'commit', '--amend', '-m', 'fix'])
    const lines = result.split('\n').filter((l) => l.trim())
    expect(lines).toHaveLength(1)
    expect(result).toContain('lint')
  })
})

// --------------------------------------------------------------------------- GitPushFilter — dispatch ---------------------------------------------------------------------------

describe('GitPushFilter dispatch', () => {
  it('is registered for git push', () => {
    expect(selectFilter(['git', 'push'])?.name).toBe('git-push')
  })

  it('does not match git commit', () => {
    expect(selectFilter(['git', 'commit', '-m', 'x'])?.name).not.toBe('git-push')
  })

  it('does not match non-git commands', () => {
    expect(gitPushFilter.matches(['hg', 'push'])).toBe(false)
  })

  it('does not match git pull', () => {
    expect(gitPushFilter.matches(['git', 'pull'])).toBe(false)
  })
})

// --------------------------------------------------------------------------- GitPushFilter — passing pytest dots ---------------------------------------------------------------------------

const _PYTEST_DOTS_PASSING =
  '.'.repeat(50) + ' [ 10%]\n' +
  '.'.repeat(50) + ' [ 20%]\n' +
  '.'.repeat(50) + ' [ 30%]\n' +
  '.'.repeat(50) + ' [ 40%]\n' +
  '.'.repeat(50) + ' [ 50%]\n' +
  '.'.repeat(50) + ' [ 60%]\n' +
  '.'.repeat(50) + ' [ 70%]\n' +
  '.'.repeat(50) + ' [ 80%]\n' +
  '.'.repeat(50) + ' [ 90%]\n' +
  '.'.repeat(50) + ' [100%]\n' +
  '8333 passed in 9m 21s\n' +
  '   abc123..def456  main -> origin/main'

describe('GitPushFilter passing tests', () => {
  it('compressed to ≤2 non-empty lines', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_PASSING, ['git', 'push'])
    const lines = result.split('\n').filter((l) => l.trim())
    expect(lines.length).toBeLessThanOrEqual(2)
  })

  it('contains test count', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_PASSING, ['git', 'push'])
    expect(result).toContain('8333')
    expect(result.toLowerCase()).toContain('passed')
  })

  it('contains ref update', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_PASSING, ['git', 'push'])
    expect(result).toMatch(/origin\/main|main/)
  })

  it('much shorter than input', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_PASSING, ['git', 'push'])
    expect(result.length).toBeLessThan(_PYTEST_DOTS_PASSING.length / 3)
  })

  it('simple push with no dots passes through', () => {
    const simple = '   abc123..def456  main -> origin/main\nBranch \'main\' set up to track remote branch \'main\'.'
    const result = apply(gitPushFilter, simple, ['git', 'push'])
    expect(result).toContain('origin/main')
  })
})

// --------------------------------------------------------------------------- GitPushFilter — failing pytest dots ---------------------------------------------------------------------------

const _PYTEST_DOTS_FAILING =
  '.'.repeat(40) + 'F' + '.'.repeat(9) + ' [ 10%]\n' +
  '.'.repeat(50) + ' [ 20%]\n' +
  'FAILED tests/test_foo.py::test_bar - AssertionError: expected 1 got 2\n' +
  '.'.repeat(48) + 'FF [100%]\n' +
  '3 failed, 8330 passed in 9m 45s\n' +
  '   abc123..def456  main -> origin/main'

describe('GitPushFilter failing tests', () => {
  it('preserves failure info in output', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_FAILING, ['git', 'push'], { exitCode: 1 })
    expect(result).toMatch(/FAILED|failed/i)
  })

  it('preserves error message', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_FAILING, ['git', 'push'], { exitCode: 1 })
    expect(result).toMatch(/AssertionError|test_bar/)
  })

  it('strips dot-only lines', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_FAILING, ['git', 'push'], { exitCode: 1 })
    for (const ln of result.split('\n')) {
      expect(ln).not.toMatch(/^[.sF ]+(?:\[\s*\d+%\])?$/)
    }
  })
})

describe('GitPushFilter judges the hook by failure counts, not by the word failed', () => {
  // FORMAT-DERIVED: pytest's closing line lists counts per outcome (`1 xfailed`, `0 failed`) -- pytest _pytest/terminal.py build_summary_stats_line; `xfailed` and `0 failed` are not failures.
  const dots = '.'.repeat(50) + ' [100%]\n'
  const ref = '   abc123..def456  main -> main'
  it.each([
    ['an xfailed count', '8330 passed, 1 xfailed in 9m 21s'],
    ['a zero failed count', '8330 passed, 0 failed in 9m 21s'],
    ['xfailed and xpassed', '8330 passed, 2 xfailed, 1 xpassed in 9s'],
  ])('reports a landed push as landed with %s', (_n, summary) => {
    const out = apply(gitPushFilter, dots + summary + '\n' + ref, ['git', 'push'])
    expect(out.startsWith('pre-push FAILED')).toBe(false)
    expect(out).toContain('pre-push ✔')
    expect(out).toContain('main -> main')
  })
  it.each([
    ['failed', '3 failed, 8330 passed in 9m 45s'],
    ['failed with xfailed', '1 failed, 5 xfailed, 8330 passed in 9s'],
    ['errors', '8330 passed, 2 errors in 9s'],
  ])('still reports a hook with %s as failed', (_n, summary) => {
    const out = apply(gitPushFilter, dots + 'FAILED tests/test_a.py::t - boom\n' + summary + '\n' + ref, ['git', 'push'], { exitCode: 1 })
    expect(out.startsWith('pre-push FAILED')).toBe(true)
    expect(out).toContain('boom')
  })
})

// --------------------------------------------------------------------------- GitPushFilter — per-error-block truncation cap ---------------------------------------------------------------------------

function _tracebackLines(label: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `    traceback line ${i} for ${label}`).join('\n')
}

const _PYTEST_DOTS_SINGLE_BLOCK_OVERFLOW =
  '.'.repeat(40) + 'F' + '.'.repeat(9) + ' [ 10%]\n' +
  'FAILED tests/test_foo.py::test_bar - AssertionError: expected 1 got 2\n' +
  _tracebackLines('foo', 40) + '\n' +
  '\n' +
  '1 failed, 8330 passed in 9m 45s\n' +
  '   abc123..def456  main -> origin/main'

const _PYTEST_DOTS_TWO_BLOCKS_OVERFLOW =
  '.'.repeat(40) + 'F' + '.'.repeat(9) + ' [ 10%]\n' +
  'FAILED tests/test_foo.py::test_bar - AssertionError: expected 1 got 2\n' +
  _tracebackLines('foo', 40) + '\n' +
  '\n' +
  'FAILED tests/test_baz.py::test_qux - ValueError: bad value\n' +
  _tracebackLines('baz', 40) + '\n' +
  '\n' +
  '2 failed, 8330 passed in 9m 45s\n' +
  '   abc123..def456  main -> origin/main'

describe('GitPushFilter single failure block overflow', () => {
  it('emits exactly one omission marker with the correct count', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_SINGLE_BLOCK_OVERFLOW, ['git', 'push'], {
      exitCode: 1,
    })
    const markers = result.match(/\[token-goat: \+(\d+) more error lines omitted\]/g) ?? []
    expect(markers).toHaveLength(1)
    expect(result).toContain('[token-goat: +11 more error lines omitted]')
    expect(result).toContain('traceback line 0 for foo')
    expect(result).toContain('traceback line 28 for foo')
    expect(result).not.toContain('traceback line 30 for foo')
  })
})

describe('GitPushFilter two failure blocks each overflowing', () => {
  it('keeps both blocks and gives each its own accurate omission marker', () => {
    const result = apply(gitPushFilter, _PYTEST_DOTS_TWO_BLOCKS_OVERFLOW, ['git', 'push'], {
      exitCode: 1,
    })

    expect(result).toContain('test_bar')
    expect(result).toContain('test_qux')

    const markers = result.match(/\[token-goat: \+(\d+) more error lines omitted\]/g) ?? []
    expect(markers).toHaveLength(2)
    expect(result).toContain('[token-goat: +11 more error lines omitted]')

    expect(result).toContain('traceback line 0 for foo')
    expect(result).toContain('traceback line 28 for foo')
    expect(result).not.toContain('traceback line 30 for foo')

    expect(result).toContain('traceback line 0 for baz')
    expect(result).toContain('traceback line 28 for baz')
    expect(result).not.toContain('traceback line 30 for baz')
  })
})

// --------------------------------------------------------------------------- GitPushFilter — remote/local progress ---------------------------------------------------------------------------

const _REMOTE_PROGRESS_SMALL =
  'Enumerating objects: 5, done.\n' +
  'Counting objects:   0% (1/5)\n' +
  'Counting objects:  20% (1/5)\n' +
  'Counting objects:  40% (2/5)\n' +
  'Counting objects:  60% (3/5)\n' +
  'Counting objects:  80% (4/5)\n' +
  'Counting objects: 100% (5/5), done.\n' +
  'Delta compression using up to 8 threads\n' +
  'Compressing objects:  33% (1/3)\n' +
  'Compressing objects:  67% (2/3)\n' +
  'Compressing objects: 100% (3/3), done.\n' +
  'Writing objects:  33% (1/3)\n' +
  'Writing objects:  67% (2/3)\n' +
  'Writing objects: 100% (3/3), 1.02 KiB | 1.02 MiB/s, done.\n' +
  'Total 3 (delta 1), reused 0 (delta 0), pack-reused 0\n' +
  'remote: Resolving deltas:   0% (0/1)\n' +
  'remote: Resolving deltas: 100% (1/1), completed with 1 local object.\n' +
  'remote: \n' +
  'remote: Create a pull request for \'feat/new\' on GitHub by visiting:\n' +
  'remote:   https://github.com/owner/repo/pull/new/feat/new\n' +
  'remote: \n' +
  'To github.com:owner/repo.git\n' +
  '   7f3a1b2..9c4d5e6  feat/new -> feat/new'

describe('GitPushFilter remote progress', () => {
  it('activates and compresses (output shorter than input)', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result.length).toBeLessThan(_REMOTE_PROGRESS_SMALL.length)
  })

  it('strips intermediate progress lines', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).not.toContain('Counting objects:  20%')
    expect(result).not.toContain('Counting objects:  40%')
    expect(result).not.toContain('Compressing objects:  33%')
    expect(result).not.toContain('Writing objects:  33%')
    expect(result).not.toContain('remote: Resolving deltas:   0%')
  })

  it('keeps final stage line (100%)', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).toContain('Counting objects: 100%')
    expect(result).toContain('Compressing objects: 100%')
    expect(result).toContain('Writing objects: 100%')
    expect(result).toContain('remote: Resolving deltas: 100%')
  })

  it('drops blank remote: lines', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    for (const ln of result.split('\n')) {
      expect(ln.trim()).not.toBe('remote:')
    }
  })

  it('preserves PR URL', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).toContain('https://github.com/owner/repo/pull/new/feat/new')
  })

  it('preserves ref update line', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).toContain('7f3a1b2..9c4d5e6')
    expect(result).toContain('feat/new')
  })

  it('preserves To line', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).toContain('To github.com:owner/repo.git')
  })

  it('non-progress informational lines pass through', () => {
    const result = apply(gitPushFilter, _REMOTE_PROGRESS_SMALL, ['git', 'push'])
    expect(result).toContain('Enumerating objects: 5, done.')
    expect(result).toContain('Delta compression using up to 8 threads')
    expect(result).toContain('Total 3 (delta 1)')
  })

  it('no-progress input passes through unchanged', () => {
    const simple = 'To github.com:owner/repo.git\n   7f3a1b2..9c4d5e6  main -> main'
    const result = apply(gitPushFilter, simple, ['git', 'push'])
    expect(result).toBe(simple)
  })

  it('error line during push kept', () => {
    const output =
      'Counting objects:   0% (1/10)\n' +
      'Counting objects: 100% (10/10), done.\n' +
      "error: failed to push some refs to 'github.com:owner/repo.git'\n" +
      'hint: Updates were rejected because the remote contains work that you do not have locally.\n' +
      'To github.com:owner/repo.git\n' +
      ' ! [rejected]  main -> main (non-fast-forward)'
    const result = apply(gitPushFilter, output, ['git', 'push'], { exitCode: 1 })
    expect(result).toContain('error: failed to push some refs')
    expect(result).toContain('hint: Updates were rejected')
    expect(result).toContain('[rejected]')
  })
})

// Fixture provenance: HAND-DERIVED (dot and summary lines written by hand; rejection wording copied from the error-line test above; no real push capture on this host).
describe('GitPushFilter dots then a push that did not land', () => {
  const dots = '....  [ 50%]\n4 passed in 0.12s\n'
  const rejected =
    'To github.com:owner/repo.git\n' +
    ' ! [rejected]  main -> main (non-fast-forward)\n' +
    "error: failed to push some refs to 'github.com:owner/repo.git'\n" +
    'hint: Updates were rejected because the remote contains work that you do not have locally.'

  it('rejected push is not framed as pushed when the exit code is non-zero', () => {
    const result = apply(gitPushFilter, dots + rejected, ['git', 'push'], { exitCode: 1 })
    expect(result).not.toMatch(/^pushed /m)
    expect(result).toContain(' ! [rejected]  main -> main (non-fast-forward)')
    expect(result).toContain("error: failed to push some refs to 'github.com:owner/repo.git'")
  })

  it('rejected push is not framed as pushed when the exit code is unknown', () => {
    const result = apply(gitPushFilter, dots + rejected, ['git', 'push'])
    expect(result).not.toMatch(/^pushed /m)
    expect(result).toContain(' ! [rejected]  main -> main (non-fast-forward)')
    expect(result).toContain("error: failed to push some refs to 'github.com:owner/repo.git'")
  })

  it('blank-only hook line does not turn a good push into a dot summary', () => {
    const good = '   \nTo github.com:owner/repo.git\n   7f3a1b2..9c4d5e6  main -> main'
    const result = apply(gitPushFilter, good, ['git', 'push'])
    expect(result).not.toMatch(/^pushed /m)
    expect(result).toContain('   7f3a1b2..9c4d5e6  main -> main')
  })

  it('remote pull request link survives a good push that also has dots', () => {
    const good =
      '..........  [100%]\n' +
      '10 passed in 1.02s\n' +
      'To github.com:owner/repo.git\n' +
      '   7f3a1b2..9c4d5e6  feat/new -> feat/new\n' +
      "remote: Create a pull request for 'feat/new' on GitHub by visiting:\n" +
      'remote:      https://github.com/owner/repo/pull/new/feat/new'
    const result = apply(gitPushFilter, good, ['git', 'push'])
    expect(result).toContain('https://github.com/owner/repo/pull/new/feat/new')
    expect(result).toContain('7f3a1b2..9c4d5e6  feat/new -> feat/new')
  })
})

// --------------------------------------------------------------------------- GitCommitFilter — CRLF warning stripping (postNormalise) ---------------------------------------------------------------------------

describe('GitCommitFilter CRLF warning stripping', () => {
  it('strips modern single-line CRLF warning', () => {
    const crlfWarning =
      "warning: in the working copy of 'src/a.py', LF will be replaced by CRLF the next time Git touches it"
    const commitOutput = '[main abc1234] feat: test\n 1 file changed'
    // The filter should strip the CRLF warning via postNormalise
    const result = apply(gitCommitFilter, crlfWarning + '\n' + commitOutput, ['git', 'commit', '-m', 'x'])
    expect(result).not.toContain('next time Git touches it')
    expect(result).toContain('abc1234')
  })

  it('strips legacy two-line CRLF warning pair', () => {
    const crlfPair =
      'warning: LF will be replaced by CRLF in src/a.py.\n' +
      'The file will have its original line endings in your working directory'
    const commitOutput = '[main abc1234] feat: test\n 1 file changed'
    const result = apply(gitCommitFilter, crlfPair + '\n' + commitOutput, ['git', 'commit', '-m', 'x'])
    expect(result).not.toContain('will be replaced')
    expect(result).not.toContain('original line endings')
    expect(result).toContain('abc1234')
  })
})

// GitBlameFilter regex fix for filename column (-C/-M)
describe('GitBlameFilter with filename column', () => {
  it('matches blame lines with optional filename between hash and author', () => {
    // The regex now allows an optional filename column (e.g., from git blame -C/-M) before the (Author Name date) parenthesis
    const text = [
      'abc1234a src/module.py (Alice 2025-01-01 10:00:00 +0000  1)    def function_1(): pass',
      'abc1234a src/module.py (Alice 2025-01-01 10:00:00 +0000  2)    def function_2(): pass',
      'abc1234a src/module.py (Alice 2025-01-01 10:00:00 +0000  3)    def function_3(): pass',
      'def5678b src/other.py   (Bob   2025-01-02 10:00:00 +0000  4)    def function_4(): pass',
    ].join('\n')
    const result = apply(gitBlameFilter, text, ['git', 'blame'])
    // Should properly collapse Alice's 3 consecutive lines
    expect(result).toContain('more lines by Alice')
    expect(result).toContain('abc1234')
    expect(result).toContain('Bob')
  })

  it('still handles normal blame without filename column', () => {
    // Verify the regex change doesn't break normal (no filename) blame output
    const text =
      '^abc1234 (Alice 2025-01-01 10:00:00 +0000  1)    line1\n' +
      '^abc1234 (Alice 2025-01-01 10:00:00 +0000  2)    line2\n' +
      '^abc1234 (Alice 2025-01-01 10:00:00 +0000  3)    line3\n' +
      '^def5678 (Bob   2025-01-02 10:00:00 +0000  4)    line4\n'
    const result = apply(gitBlameFilter, text, ['git', 'blame'])
    expect(result).toContain('Alice')
    expect(result).toContain('Bob')
    expect(result).toContain('more lines by Alice')
  })
})

// --------------------------------------------------------------------------- GitFilter (generic catch-all) diff/show branch — [bash_diff].max_hunks_per_file
//
// Note: in production, `selectFilter` picks GitDiffFilter (registered before GitFilter in GIT_FILTERS, subcommands ['diff', 'show']) for real `git diff`/ `git show` invocations, so this branch inside GitFilter.compress is not reached via the live dispatch path. It remains real, directly-testable code (exercised here the same way the rest of this suite exercises GitFilter), so the hardcoded-vs-config behavior is still verified against the actual compression function, per this project's precedent for tool-filter internals with no CLI-level exercise path. ---------------------------------------------------------------------------

function makeMultiHunkDiff(nHunks: number): string {
  const hunks: string[] = []
  for (let h = 0; h < nHunks; h++) {
    hunks.push(`@@ -${h * 10 + 1},3 +${h * 10 + 1},3 @@`)
    hunks.push(' context line')
    hunks.push(`-old line ${h}`)
    hunks.push(`+new line ${h}`)
  }
  return ['diff --git a/big.py b/big.py', '--- a/big.py', '+++ b/big.py', ...hunks].join('\n')
}

describe('GitFilter diff/show fallback delegates to the live diff compressor', () => {
  // GitDiffFilter claims both subcommands and is registered ahead of the generic GitFilter, so this branch is never dispatched -- the selectFilter assertions earlier in this file are what establish that. It used to carry its own near-duplicate diff compressor, and that copy had drifted from the live one: it built its stat-only view by walking only the `diff --git` blocks, so every standalone notice between them was dropped without a word, and it returned before appending stderr, so a diff large enough to trigger the stat view discarded whatever git wrote there. Neither defect was reachable and neither was catchable. The branch now delegates instead of reimplementing, and this pins the delegation so a second copy cannot grow back. It also subsumes what this block used to assert, that the fallback honors [bash_diff].max_hunks_per_file: whatever the live compressor does with that knob, the fallback now does too, by construction.
  it('produces byte-identical output to GitDiffFilter for both subcommands', () => {
    // 60 hunks, not 6: under the default cap of 10 a 6-hunk diff is returned unchanged, and the net-benefit floor then hands back the input for a non-delegating fallback too, so both sides are the passthrough and the assertion holds no matter what the branch does. Verified by mutation: with 6 hunks, replacing the delegation with `return stdout` left this test green.
    const diff = makeMultiHunkDiff(60)
    const live = new GitDiffFilter()
    for (const sub of ['diff', 'show']) {
      const viaFallback = apply(_gitFilter, diff, ['git', sub])
      // Guard the guard: if the compressor ever stops shrinking this fixture, the equality above goes vacuous again rather than failing.
      expect(viaFallback.length).toBeLessThan(diff.length - 100)
      expect(viaFallback).toBe(apply(live, diff, ['git', sub]))
    }
  })
})

// --------------------------------------------------------------------------- GitDiffFilter (the filter actually reached by real `git diff`/`git show` invocations, via GIT_FILTERS' selectFilter ordering) — [bash_diff].max_hunks_per_file
//
// Regression coverage for a real gap: GitDiffFilter routes to _compressGitDiffBody, which only trimmed the CONTENT of individual large hunks (MAX_HUNK_CHANGED) but never capped the NUMBER of hunks kept per file -- so a configured [bash_diff].max_hunks_per_file had zero effect on `git diff`/`git show` output, unlike the raw `diff` command (shell_file.ts's DiffFilter), which did honor it. ---------------------------------------------------------------------------

describe('GitDiffFilter (live git diff/show path) honors [bash_diff].max_hunks_per_file', () => {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })

  afterEach(() => {
    invalidateConfigCache()
    try {
      fs.unlinkSync(configPath())
    } catch {
      // ok — may not exist
    }
  })

  it('a low configured max_hunks_per_file caps the number of hunks kept, with a density-cap note', () => {
    const cfg = defaultConfig()
    cfg.bash_diff.max_hunks_per_file = 2
    saveConfig(cfg)

    const out = apply(gitDiffFilter, makeMultiHunkDiff(6), ['git', 'diff'])
    expect(out).toContain('more hunks, avg density')
    // Only 2 of the 6 hunks should survive.
    const survivingLines = [0, 1, 2, 3, 4, 5].filter((h) => out.includes(`new line ${h}`))
    expect(survivingLines.length).toBe(2)
  })

  it('selectFilter routes real `git diff` to this filter (confirms the config path above is live, not dead code)', () => {
    expect(selectFilter(['git', 'diff'])).toBeInstanceOf(GitDiffFilter)
  })
})
