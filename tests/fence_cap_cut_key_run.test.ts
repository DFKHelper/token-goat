/** Regression: a file whose private key has a BEGIN line and no END line (a truncated key) hid only the BEGIN line, so a changed body line below it was printed in a diff. The unbroken run of key-shaped lines after a lone BEGIN line is now key text too. Provenance: the diffs are written by hand in git's unified zero-context format (FORMAT-DERIVED from git-diff(1)); the key text is built at run time from harmless filler so no secret scanner matches this file; expected hidden and printed lines are HAND-DERIVED. */
import { describe, expect, it } from 'vitest'

import { hideKeyBlockHunks, privateKeyBlockLines } from '../src/fence_cap.js'

const BEGIN = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ')
const END = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ')
const PLACEHOLDER = '[REDACTED:private_key_block]'
const filler = (c: string): string => c.repeat(64)

type Shape = { name: string; wrap: (body: string) => string; eol: string }
const SHAPES: Shape[] = [
  { name: 'plain', wrap: (b) => b, eol: '' },
  { name: 'indented', wrap: (b) => `    ${b}`, eol: '' },
  { name: 'quoted', wrap: (b) => `  "${b}",`, eol: '' },
  { name: 'CRLF', wrap: (b) => b, eol: '\r' },
]

/** A new-side text of eight lines: prose, BEGIN, three body lines, an ordinary line, and two more ordinary lines. */
function fileText(shape: Shape, withEnd = false): string {
  const e = shape.eol
  const lines = ['intro text here', BEGIN, shape.wrap(filler('A')), shape.wrap(filler('B')), shape.wrap(filler('C'))]
  if (withEnd) lines.push(END)
  lines.push('ordinary changed line', 'tail line one', 'tail line two')
  return lines.map((l) => `${l}${e}`).join('\n')
}

/** A zero-context diff that changes body line 4 and the ordinary line at `ordinaryAt`. */
function diffOf(shape: Shape, ordinaryAt: number): string {
  const e = shape.eol
  return [
    'diff --git a/k.txt b/k.txt',
    '--- a/k.txt',
    '+++ b/k.txt',
    '@@ -4 +4 @@',
    `-${shape.wrap(filler('x'))}${e}`,
    `+${shape.wrap(filler('B'))}${e}`,
    `@@ -${ordinaryAt} +${ordinaryAt} @@`,
    `-old ordinary${e}`,
    `+ordinary changed line${e}`,
    '',
  ].join('\n')
}

describe('a private key with a BEGIN line and no END line', () => {
  for (const shape of SHAPES) {
    it(`hides a changed body line of a ${shape.name} key and prints the ordinary line after the run`, () => {
      const blocks = privateKeyBlockLines(fileText(shape))
      const out = hideKeyBlockHunks(diffOf(shape, 6), blocks).split('\n')
      expect(out.filter((l) => l === PLACEHOLDER)).toHaveLength(2)
      expect(out.some((l) => l.includes(filler('x')) || l.includes(filler('B')))).toBe(false)
      expect(out).toContain(`-old ordinary${shape.eol}`)
      expect(out).toContain(`+ordinary changed line${shape.eol}`)
    })
  }

  it('covers the BEGIN line through the last line of the unbroken run', () => {
    expect(privateKeyBlockLines(fileText(SHAPES[0] as Shape))).toEqual([[2, 5]])
  })

  it('keeps a block that has its END line as BEGIN through END', () => {
    expect(privateKeyBlockLines(fileText(SHAPES[0] as Shape, true))).toEqual([[2, 6]])
  })

  it('stops the run at a blank line', () => {
    const text = ['x', BEGIN, filler('A'), '', filler('B')].join('\n')
    expect(privateKeyBlockLines(text)).toEqual([[2, 3]])
  })

  it('leaves a lone BEGIN marker in prose as a one-line block, so a changed line in another hunk stays printed', () => {
    const text = ['intro', `the file starts a key with ${BEGIN} and then says more`, 'prose after the marker', 'more prose here'].join('\n')
    expect(privateKeyBlockLines(text)).toEqual([[2, 2]])
    const diff = ['diff --git a/n b/n', '--- a/n', '+++ b/n', '@@ -4 +4 @@', '-before', '+more prose here', ''].join('\n')
    expect(hideKeyBlockHunks(diff, privateKeyBlockLines(text))).toBe(diff)
  })
})
