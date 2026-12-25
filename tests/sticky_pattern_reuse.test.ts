import { describe, expect, it } from 'vitest'
import { compileGuardedRegex } from '../src/regex_guard.js'
import { matchScopeLines, type ScopeFile } from '../src/inline_grep_scan.js'
import { sliceTranscript } from '../src/transcript_extract.js'
import { compileGrepMatcher } from '../src/util.js'

type Cues = Parameters<typeof sliceTranscript>[0]

// HAND-DERIVED: each input starts with a, so a sticky match at position 0 must hit every one.
describe('a sticky (?y) pattern is tested from the start of every input', () => {
  it('compileGrepMatcher matches each candidate, not only the first', () => {
    const match = compileGrepMatcher('(?y)a')
    expect([match('a1'), match('a2'), match('a3')]).toEqual([true, true, true])
  })

  it('matchScopeLines lists every matching line of a file', () => {
    const guarded = compileGuardedRegex('(?y)a')
    if (!guarded.ok) throw new Error(guarded.reason)
    const files: ScopeFile[] = [{ abs: '/p/x.ts', key: 'x.ts', lines: ['a1', 'a2', 'b3'], indexed: true }]
    expect(matchScopeLines(guarded.re, files).map((m) => m.line)).toEqual([1, 2])
  })

  it('sliceTranscript keeps every cue whose text matches', () => {
    const cues: Cues = [
      { index: 1, startSeconds: 0, endSeconds: 1, speaker: 'a', text: 'alpha one' },
      { index: 2, startSeconds: 1, endSeconds: 2, speaker: 'a', text: 'alpha two' },
      { index: 3, startSeconds: 2, endSeconds: 3, speaker: 'a', text: 'beta three' },
    ]
    expect(sliceTranscript(cues, { grep: '(?y)alpha' }).map((c) => c.index)).toEqual([1, 2])
  })
})
