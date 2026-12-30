/** `extractFileDiff` reads a `diff --git` header where git quotes only one of the two names. Provenance: CAPTURE, the two header lines are the `diff --git` lines of `git diff --cached -M` after renaming plain.ts to a name with e-acute (bytes C3 A9) and a name with e-acute to plain2.ts in a scratch repository. */
import { describe, expect, it } from 'vitest'

import { extractFileDiff } from '../src/pr_slice.js'

const BS = String.fromCharCode(92)
const ACC = `${BS}303${BS}251`
const PLAIN_TO_QUOTED = `diff --git a/plain.ts "b/new${ACC}.ts"`
const QUOTED_TO_PLAIN = `diff --git "a/acc${ACC}.ts" b/plain2.ts`

function diffWith(header: string, others: string[]): string {
  return [...others, header, 'similarity index 100%', '+wanted body'].join('\n')
}

describe('extractFileDiff reads a header quoted on one side only', () => {
  it('finds a rename from a plain name to a non-ASCII name by either name', () => {
    const text = diffWith(PLAIN_TO_QUOTED, ['diff --git a/first.ts b/first.ts', '+first body'])
    for (const want of ['plain.ts', 'new\u00e9.ts']) {
      const block = extractFileDiff(text, want)
      expect(block).not.toBeNull()
      expect(block).toContain('+wanted body')
      expect(block).not.toContain('first body')
    }
  })

  it('finds a rename from a non-ASCII name to a plain name by either name', () => {
    const text = diffWith(QUOTED_TO_PLAIN, ['diff --git a/first.ts b/first.ts', '+first body'])
    for (const want of ['acc\u00e9.ts', 'plain2.ts']) {
      const block = extractFileDiff(text, want)
      expect(block).not.toBeNull()
      expect(block).toContain('+wanted body')
      expect(block).not.toContain('first body')
    }
  })

  it('ends the block before a half-quoted header, in both orders', () => {
    for (const header of [PLAIN_TO_QUOTED, QUOTED_TO_PLAIN]) {
      const text = ['diff --git a/first.ts b/first.ts', '+first body', header, '+next body'].join('\n')
      const block = extractFileDiff(text, 'first.ts')
      expect(block).toContain('+first body')
      expect(block).not.toContain('next body')
    }
  })

  it('keeps a plain name with a space, and a plain name holding " b/", as before', () => {
    const spaced = ['diff --git a/my file.ts b/my file.ts', '+spaced body', 'diff --git a/x b/y.ts b/x b/y.ts', '+inner body'].join('\n')
    expect(extractFileDiff(spaced, 'my file.ts')).toBe(['diff --git a/my file.ts b/my file.ts', '+spaced body'].join('\n'))
    expect(extractFileDiff(spaced, 'y.ts')).toContain('+inner body')
  })
})
