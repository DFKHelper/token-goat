/** `pr-slice` finds a file whose name git quotes in a diff header, and asks gh for 100 review comments a page. Provenance: FORMAT-DERIVED from git-diff(1) and the core.quotePath entry of git-config(1): a path with a non-ASCII byte is written in double quotes with each byte as a backslash and three octal digits. The stand-in `gh` answers by its arguments. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { extractFileDiff, fetchPrComments, listMayBeCut, PR_COMMENTS_PAGE_ROWS } from '../src/pr_slice.js'

const spawnSyncMock = vi.fn()
vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}))

const BS = String.fromCharCode(92)
/** The quoted spelling git gives `d\u00e9j\u00e0.ts`: e-acute is bytes C3 A9, a-grave is C3 A0. */
const QUOTED = `"d${BS}303${BS}251j${BS}303${BS}240.ts"`

function quotedDiff(): string {
  return [
    'diff --git a/src/plain.ts b/src/plain.ts',
    '--- a/src/plain.ts',
    '+++ b/src/plain.ts',
    '@@ -1 +1 @@',
    '-old plain',
    '+new plain',
    `diff --git "a/src/${QUOTED.slice(1)} "b/src/${QUOTED.slice(1)}`,
    `--- "a/src/${QUOTED.slice(1)}`,
    `+++ "b/src/${QUOTED.slice(1)}`,
    '@@ -1 +1 @@',
    '-old accented',
    '+new accented',
    'diff --git a/src/after.ts b/src/after.ts',
    '+after line',
  ].join('\n')
}

describe('extractFileDiff reads a quoted header', () => {
  it('finds a file by its real non-ASCII name and stops at the next header', () => {
    const block = extractFileDiff(quotedDiff(), 'src/d\u00e9j\u00e0.ts')
    expect(block).not.toBeNull()
    expect(block).toContain('+new accented')
    expect(block).not.toContain('plain')
    expect(block).not.toContain('after line')
  })

  it('still finds a plain name that follows a quoted block, and refuses a name that is not there', () => {
    expect(extractFileDiff(quotedDiff(), 'src/after.ts')).toContain('+after line')
    expect(extractFileDiff(quotedDiff(), 'src/missing.ts')).toBeNull()
  })

  it('ends a plain block at a quoted header', () => {
    const block = extractFileDiff(quotedDiff(), 'src/plain.ts')
    expect(block).toContain('+new plain')
    expect(block).not.toContain('accented')
  })
})

describe('fetchPrComments asks for 100 a page', () => {
  beforeEach(() => {
    spawnSyncMock.mockReset()
  })

  it('puts per_page=100 on the request and counts a page as 100 rows', () => {
    spawnSyncMock.mockReturnValue({ status: 0, stdout: '[]' })
    fetchPrComments('42', 'acme/widgets')
    const args = spawnSyncMock.mock.calls[0]?.[1] as string[]
    expect(args.join(' ')).toContain('repos/acme/widgets/pulls/42/comments?per_page=100')
    expect(PR_COMMENTS_PAGE_ROWS).toBe(100)
    expect(listMayBeCut(99, PR_COMMENTS_PAGE_ROWS)).toBe(false)
    expect(listMayBeCut(100, PR_COMMENTS_PAGE_ROWS)).toBe(true)
  })
})
