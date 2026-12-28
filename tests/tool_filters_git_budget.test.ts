import { describe, expect, it } from 'vitest'

import { GitDiffFilter, GitLogFilter } from '../src/tool_filters/index.js'
import * as merges from './fixtures/git_merge_hunks_real_captures.js'
import * as longPatch from './fixtures/git_long_patch_real_captures.js'

// Provenance: every input is the literal output of a git command run in a scratch repository (tests/fixtures/PROVENANCE.tsv, CAPTURE).

const diffFilter = new GitDiffFilter()
const logFilter = new GitLogFilter()

function log(stdout: string, argv: string[], maxLines?: number): string {
  return logFilter.apply(stdout, '', 0, argv, maxLines === undefined ? undefined : { maxLines }).text
}

function rowsOf(text: string): string[] {
  return text.split('\n').filter((ln) => /^\+\w+ row \d+$/.test(ln))
}

describe('a trim that would cost more than it saves is not made', () => {
  it('keeps one trailing context line rather than replace it with a longer note', () => {
    const out = diffFilter.apply(merges.SHOW_MERGE_TAIL2, '', 0, ['git', 'show']).text
    expect(out).not.toContain('trailing context line')
    expect(out.trimEnd()).toBe(merges.SHOW_MERGE_TAIL2.trimEnd())
  })
})

describe('few commits share the whole line budget', () => {
  it('keeps the whole patch of each of three commits when the cap allows it', () => {
    const out = log(longPatch.LOG_BIG_THREE, ['git', 'log', '-p', '-n3'], 1000)
    expect(rowsOf(out)).toEqual(rowsOf(longPatch.LOG_BIG_THREE))
    expect(out).not.toContain('lines omitted by token-goat')
  })

  it('does the same for one commit', () => {
    const out = log(longPatch.LOG_BIG_ONE, ['git', 'log', '-p', '-n1'], 1000)
    expect(rowsOf(out)).toEqual(rowsOf(longPatch.LOG_BIG_ONE))
  })

  it('does the same with --oneline', () => {
    const out = log(longPatch.LOG_BIG_THREE_ONELINE, ['git', 'log', '--oneline', '-p', '-n3'], 1000)
    expect(rowsOf(out)).toEqual(rowsOf(longPatch.LOG_BIG_THREE_ONELINE))
  })

  it('never gives a commit less than 30 patch lines when the cap is tight', () => {
    const out = logFilter.compress(longPatch.LOG_BIG_THREE, '', 0, ['git', 'log', '-p', '-n3'], { maxLines: 60 })
    expect(out.match(/--- patch: \d+ lines omitted by token-goat ---/g)).toHaveLength(3)
    expect(rowsOf(out)).toHaveLength(3 * (13 + 10))
  })
})
