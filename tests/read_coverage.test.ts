import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { describeReadCoverage, holdsWholeFile, MAX_NAMED_READ_RANGES, mergeLineRanges } from '../src/hooks_read_slice.js'
import { clearModuleCaches } from '../src/reset.js'
import { markCompacted, markFileTruncated } from '../src/session.js'
import { normalizePath } from '../src/paths.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Fixture provenance: HAND-DERIVED. Expected strings are computed by hand from the input ranges; the Read offset/limit tool_input keys are the host Read tool's own schema (see tests/hooks_read.test.ts::readEventWithRange).

describe('describeReadCoverage', () => {
  it('names each range with a dash and joins the last with "and"', () => {
    expect(describeReadCoverage({ wholeFile: false, ranges: [[1, 200], [640, 700]] })).toBe('You already have lines 1-200 and 640-700.')
  })

  it('states a whole-file read as such, ignoring ranges', () => {
    expect(describeReadCoverage({ wholeFile: true, ranges: [[1, 5]] })).toBe('You already have the whole file.')
  })

  it('says nothing when no range is on record', () => {
    expect(describeReadCoverage({ wholeFile: false, ranges: [] })).toBe('')
  })

  it('writes a lone single-line range as "line N"', () => {
    expect(describeReadCoverage({ wholeFile: false, ranges: [[7, 7]] })).toBe('You already have line 7.')
  })

  it('merges overlapping and directly adjacent ranges but not ones with a gap', () => {
    expect(mergeLineRanges([[10, 20], [1, 12], [21, 30], [32, 40]])).toEqual([[1, 30], [32, 40]])
    expect(describeReadCoverage({ wholeFile: false, ranges: [[10, 20], [1, 12], [21, 30], [32, 40]] })).toBe('You already have lines 1-30 and 32-40.')
  })

  it('names at most MAX_NAMED_READ_RANGES ranges and counts the rest', () => {
    const ranges: Array<[number, number]> = []
    for (let i = 0; i < MAX_NAMED_READ_RANGES + 2; i++) ranges.push([i * 10 + 1, i * 10 + 5])
    const text = describeReadCoverage({ wholeFile: false, ranges })
    expect(text).toBe('You already have lines 1-5, 11-15, 21-25, 31-35, 41-45 and 2 more ranges.')
    expect(text).not.toContain('51-55')
  })
  it('says "1 more range" in the singular for one omitted range', () => {
    const ranges: Array<[number, number]> = []
    for (let i = 0; i < MAX_NAMED_READ_RANGES + 1; i++) ranges.push([i * 10 + 1, i * 10 + 5])
    expect(describeReadCoverage({ wholeFile: false, ranges })).toBe('You already have lines 1-5, 11-15, 21-25, 31-35, 41-45 and 1 more range.')
  })
})

describe('mergeLineRanges edge cases', () => {
  it('absorbs a nested range', () => {
    expect(mergeLineRanges([[1, 100], [20, 30]])).toEqual([[1, 100]])
  })

  it('collapses duplicates', () => {
    expect(mergeLineRanges([[5, 9], [5, 9]])).toEqual([[5, 9]])
  })

  it('keeps a [0, n] range as given and joins it to line 1', () => {
    expect(mergeLineRanges([[0, 10], [11, 20]])).toEqual([[0, 20]])
  })

  it('handles a huge end without overflowing into a neighbour', () => {
    expect(mergeLineRanges([[1, Number.MAX_SAFE_INTEGER], [5, 9]])).toEqual([[1, Number.MAX_SAFE_INTEGER]])
  })

  it('does not mutate its input', () => {
    const input: Array<[number, number]> = [[10, 20], [1, 12]]
    mergeLineRanges(input)
    expect(input).toEqual([[10, 20], [1, 12]])
  })
})

describe('holdsWholeFile', () => {
  const base = { fullReads: 1, truncated: false, knownChanged: false }
  it('is true only for a whole-file read, untruncated and unchanged', () => {
    expect(holdsWholeFile(base)).toBe(true)
    expect(holdsWholeFile({ ...base, fullReads: 0 })).toBe(false)
    expect(holdsWholeFile({ ...base, truncated: true })).toBe(false)
    expect(holdsWholeFile({ ...base, knownChanged: true })).toBe(false)
  })
})

describe('re-read note through the real pre-read hook', () => {
  const tmpFiles: string[] = []

  beforeEach(() => {
    clearModuleCaches()
  })

  afterEach(() => {
    vi.useRealTimers()
    clearModuleCaches()
    for (const p of tmpFiles.splice(0)) fs.rmSync(p, { force: true })
  })

  function scratchFile(): string {
    const p = path.join(os.tmpdir(), `tg-read-coverage-${process.pid}-${Math.random().toString(36).slice(2)}.bin`)
    fs.writeFileSync(p, Array.from({ length: 800 }, (_, i) => `line ${i + 1}: some sample content here`).join('\n'))
    tmpFiles.push(p)
    backdate(p)
    return p
  }

  function ranged(filePath: string, offset: number, limit: number) {
    return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath, offset, limit }, sessionId: 'test' })
  }

  it('names the line ranges already read when a later read overlaps them', () => {
    const p = scratchFile()
    for (const [offset, limit] of [[1, 200], [640, 61]] as const) {
      expect(preReadHandler(ranged(p, offset, limit)).hookType).toBe('pass')
      postReadHandler(ranged(p, offset, limit))
    }
    const third = preReadHandler(ranged(p, 190, 50))
    expect(third.hookType).toBe('context')
    if (third.hookType === 'context') {
      expect(third.context).toContain('was already read this session')
      expect(third.context).toContain('You already have lines 1-200 and 640-700.')
    }
  })

  function smallFile(): string {
    const p = path.join(os.tmpdir(), `tg-read-coverage-small-${process.pid}-${Math.random().toString(36).slice(2)}.bin`)
    fs.writeFileSync(p, Array.from({ length: 30 }, (_, i) => `row ${i + 1}: short`).join('\n'))
    tmpFiles.push(p)
    backdate(p)
    return p
  }

  // An mtime within a timestamp tick of the read counts as a change (rereadIdentity), so a fresh fixture is aged to keep the stat basis honest.
  function backdate(p: string): void {
    const old = new Date(Date.now() - 3_600_000)
    fs.utimesSync(p, old, old)
  }

  function whole(filePath: string) {
    return makeHookEvent({ toolName: 'Read', toolInput: { file_path: filePath }, sessionId: 'test' })
  }

  function contextOf(out: ReturnType<typeof preReadHandler>): string {
    expect(out.hookType).toBe('context')
    return out.hookType === 'context' ? out.context : ''
  }

  it('states the whole file when a whole-file read stands', () => {
    const p = smallFile()
    expect(preReadHandler(whole(p)).hookType).toBe('pass')
    postReadHandler(whole(p))
    expect(contextOf(preReadHandler(whole(p)))).toContain('You already have the whole file.')
  })

  it('does not claim the whole file after a truncated read', () => {
    const p = smallFile()
    preReadHandler(whole(p))
    postReadHandler(whole(p))
    markFileTruncated(normalizePath(p))
    expect(contextOf(preReadHandler(whole(p)))).not.toContain('whole file')
  })

  it('does not claim the whole file once it changed on disk', () => {
    const p = smallFile()
    preReadHandler(whole(p))
    postReadHandler(whole(p))
    fs.writeFileSync(p, Array.from({ length: 45 }, (_, i) => `changed ${i + 1}: other text`).join('\n'))
    expect(contextOf(preReadHandler(whole(p)))).not.toContain('You already have')
  })

  it('treats a ranged read after a compaction as a first read, with no note at all', () => {
    const p = smallFile()
    preReadHandler(ranged(p, 1, 10))
    postReadHandler(ranged(p, 1, 10))
    markCompacted(Date.now() + 5000)
    expect(preReadHandler(ranged(p, 5, 10)).hookType).toBe('pass')
  })

  it('treats a whole read after a compaction as a first read, not a re-read', () => {
    const p = smallFile()
    preReadHandler(whole(p))
    postReadHandler(whole(p))
    markCompacted(Date.now() + 5000)
    expect(preReadHandler(whole(p)).hookType).toBe('pass')
  })

  it('names only the ranges read since a compaction, never the whole file read before it', () => {
    const p = scratchFile()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    preReadHandler(whole(p))
    postReadHandler(whole(p))
    vi.setSystemTime(Date.now() + 2000)
    markCompacted(Date.now() - 1000)
    expect(preReadHandler(ranged(p, 1, 200)).hookType).toBe('pass')
    postReadHandler(ranged(p, 1, 200))
    const out = preReadHandler(ranged(p, 190, 50))
    expect(out.hookType, JSON.stringify(out)).toBe('context')
    const text = contextOf(out)
    expect(text).toContain('You already have lines 1-200.')
    expect(text).not.toContain('whole file')
  })

  it('names no stale line ranges once the file changed on disk', () => {
    const p = smallFile()
    preReadHandler(ranged(p, 1, 10))
    postReadHandler(ranged(p, 1, 10))
    preReadHandler(whole(p))
    postReadHandler(whole(p))
    fs.writeFileSync(p, Array.from({ length: 45 }, (_, i) => `changed ${i + 1}: other text`).join('\n'))
    const out = preReadHandler(whole(p))
    const text = out.hookType === 'context' ? out.context : ''
    expect(out.hookType, 'a changed file is re-read with a note, not denied or passed silently').toBe('context')
    expect(text).not.toContain('You already have')
  })

  it('names the first ranges and counts the rest through the hook past the cap', () => {
    const p = scratchFile()
    for (let i = 0; i < MAX_NAMED_READ_RANGES + 2; i++) {
      const offset = i * 100 + 1
      expect(preReadHandler(ranged(p, offset, 20)).hookType).toBe('pass')
      postReadHandler(ranged(p, offset, 20))
    }
    const text = contextOf(preReadHandler(ranged(p, 15, 10)))
    expect(text).toContain('You already have lines 1-20, 101-120, 201-220, 301-320, 401-420 and 2 more ranges.')
    expect(text).not.toContain('601-620')
  })
})
