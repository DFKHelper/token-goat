import { describe, expect, it } from 'vitest'

import { GitCommitFilter, GitDiffFilter, GitLogFilter } from '../src/tool_filters/index.js'
import * as cap from './fixtures/git_revisions_real_captures.js'

// Provenance: every input is the literal output of a git command run in a scratch repository (tests/fixtures/PROVENANCE.tsv, CAPTURE).

const diffFilter = new GitDiffFilter()
const logFilter = new GitLogFilter()
const commitFilter = new GitCommitFilter()

function run(filter: GitDiffFilter | GitLogFilter, stdout: string, argv: string[], maxLines?: number): string {
  return filter.apply(stdout, '', 0, argv, maxLines === undefined ? undefined : { maxLines }).text
}

// A header line names a commit, its author, its date, its parents, a tag or a message line (git indents a message by four spaces).
const HEADER_LINE_RE = /^(?:commit [0-9a-f]{7,}|Author: |Date: |Merge: |tag |Tagger: | {4}\S)/

function headerLines(text: string): string[] {
  return text.split('\n').filter((ln) => HEADER_LINE_RE.test(ln))
}

function expectEveryHeaderKept(input: string, output: string): void {
  const kept = new Set(output.split('\n'))
  const lost = headerLines(input).filter((ln) => !kept.has(ln))
  expect(lost).toEqual([])
}

describe('git show of several revisions keeps every header', () => {
  it('keeps the hash, author, date and message of all three revisions with patches', () => {
    expectEveryHeaderKept(cap.SHOW_THREE_PATCH, run(diffFilter, cap.SHOW_THREE_PATCH, ['git', 'show', 'a', 'b', 'c']))
  })

  it('keeps every header of three revisions with file lists', () => {
    expectEveryHeaderKept(cap.SHOW_THREE_STAT, run(diffFilter, cap.SHOW_THREE_STAT, ['git', 'show', '--stat', 'a', 'b', 'c']))
  })

  it('keeps every header with a merge among the revisions, patch and file list', () => {
    expectEveryHeaderKept(cap.SHOW_MERGE_AMONG_PATCH, run(diffFilter, cap.SHOW_MERGE_AMONG_PATCH, ['git', 'show', 'a', 'm', 'c']))
    expectEveryHeaderKept(cap.SHOW_MERGE_AMONG_STAT, run(diffFilter, cap.SHOW_MERGE_AMONG_STAT, ['git', 'show', '--stat', 'a', 'm', 'c']))
  })

  it('keeps the annotated tag block first and the commit after it', () => {
    expectEveryHeaderKept(cap.SHOW_TAG_FIRST, run(diffFilter, cap.SHOW_TAG_FIRST, ['git', 'show', 'v1', 'c']))
    expectEveryHeaderKept(cap.SHOW_TAG_FIRST_STAT, run(diffFilter, cap.SHOW_TAG_FIRST_STAT, ['git', 'show', '--stat', 'v1', 'c']))
  })

  it('rolls up each revision own file list under its own header', () => {
    const out = run(diffFilter, cap.SHOW_BULK_STAT, ['git', 'show', '--stat', 'a', 'b', 'c'])
    expectEveryHeaderKept(cap.SHOW_BULK_STAT, out)
    const parts = out.split(/^(?=commit [0-9a-f]{7,})/m)
    expect(parts).toHaveLength(3)
    expect(parts[0]).toContain('x/ (22 files')
    expect(parts[0]).not.toContain('y/')
    expect(parts[1]).toContain('y/ (22 files')
    expect(parts[1]).not.toContain('x/')
  })

  it('leaves a single revision as it was', () => {
    expect(run(diffFilter, cap.SHOW_ONE, ['git', 'show', 'c'])).toBe(cap.SHOW_ONE)
  })
})

describe('git log asks for a patch by what the output holds', () => {
  it('keeps the patch of a log of a line range', () => {
    const out = run(logFilter, cap.LOG_LINE_RANGE_TWELVE, ['git', 'log', '-L1,1:t.txt'])
    expect(out.split('\n').filter((ln) => ln.startsWith('diff --git '))).toHaveLength(12)
    expect(out).toContain('+head 11')
  })

  it('keeps the patch of a log with the combined-diff flag', () => {
    const out = run(logFilter, cap.LOG_COMBINED_TWELVE, ['git', 'log', '-c', '-n14'])
    expect(out).toContain('diff --combined a.txt')
    expect(out).toContain('+head 11')
  })

  it('does not take a message that quotes a diff header for a patch', () => {
    expect(cap.LOG_QUOTED_HEADER).toContain('    diff --git a/x b/x')
    const out = run(logFilter, cap.LOG_QUOTED_HEADER, ['git', 'log', '-n2'])
    expectEveryHeaderKept(cap.LOG_QUOTED_HEADER, out)
    expect(out).not.toContain('patch:')
  })
})

describe('git commit summary line', () => {
  const lefthook = '\u00bb lefthook pre-commit\n  \u2714\ufe0f  lint (0.10 seconds)\n'
  it.each([
    ['root commit', cap.ROOT_COMMIT_SUMMARY, '[main (root-commit)'],
    ['detached HEAD', cap.DETACHED_COMMIT_SUMMARY, '[detached HEAD'],
  ])('keeps the summary of a %s behind a passing hook run', (_name, summary, start) => {
    const out = commitFilter.apply(lefthook + summary, '', 0, ['git', 'commit']).text
    expect(out).toContain(start)
  })
})
