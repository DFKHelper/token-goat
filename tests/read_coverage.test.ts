import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { describeReadCoverage, MAX_NAMED_READ_RANGES, mergeLineRanges } from '../src/hooks_read_slice.js'
import { clearModuleCaches } from '../src/reset.js'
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
})

describe('re-read note through the real pre-read hook', () => {
  const tmpFiles: string[] = []

  beforeEach(() => {
    clearModuleCaches()
  })

  afterEach(() => {
    clearModuleCaches()
    for (const p of tmpFiles.splice(0)) fs.rmSync(p, { force: true })
  })

  function scratchFile(): string {
    const p = path.join(os.tmpdir(), `tg-read-coverage-${process.pid}-${Math.random().toString(36).slice(2)}.bin`)
    fs.writeFileSync(p, Array.from({ length: 800 }, (_, i) => `line ${i + 1}: some sample content here`).join('\n'))
    tmpFiles.push(p)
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
})
