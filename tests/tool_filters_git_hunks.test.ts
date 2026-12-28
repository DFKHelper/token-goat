import { describe, expect, it } from 'vitest'

import { GitDiffFilter } from '../src/tool_filters/index.js'
import * as merges from './fixtures/git_merge_hunks_real_captures.js'
import * as cap from './fixtures/git_revisions_real_captures.js'

// Provenance: every input is the literal output of a git command run in a scratch repository (tests/fixtures/PROVENANCE.tsv, CAPTURE).

const diffFilter = new GitDiffFilter()

function show(stdout: string): string {
  return diffFilter.apply(stdout, '', 0, ['git', 'show']).text
}

function expectEveryLineMatchingKept(input: string, output: string, re: RegExp): void {
  const kept = new Set(output.split('\n'))
  const lost = input.split('\n').filter((ln) => re.test(ln) && !kept.has(ln))
  expect(lost).toEqual([])
}

describe('a merge diff reads one marker column per parent', () => {
  it('keeps rows changed against the second parent only, with two parents', () => {
    expectEveryLineMatchingKept(merges.SHOW_MERGE_TAIL2, show(merges.SHOW_MERGE_TAIL2), /beta (?:side|merged)|beta line [5-8]$/)
  })

  it('keeps rows changed against the second or third parent only, with three parents', () => {
    expectEveryLineMatchingKept(merges.SHOW_MERGE_TAIL3, show(merges.SHOW_MERGE_TAIL3), /beta (?:side|merged)|beta line [5-8]$/)
  })

  it('keeps the first merge capture whole when its last rows are changed against one parent', () => {
    expectEveryLineMatchingKept(cap.SHOW_MERGE2, show(cap.SHOW_MERGE2), /alpha (?:line two|line seven|side|merged)|^ -alpha line 7$/)
  })
})

describe('a dashed comment is a changed line inside a hunk', () => {
  it('does not report a removed SQL comment as a spacing-only change', () => {
    const out = show(cap.SHOW_SQL_C)
    expect(out).not.toContain('whitespace/EOL-only')
    expect(out).toContain('--- drop me')
  })

  it('does not report an added line that starts with two plus signs as a spacing-only change', () => {
    const out = show(cap.SHOW_SQL_C)
    expect(out).toContain('+++n;')
  })
})
