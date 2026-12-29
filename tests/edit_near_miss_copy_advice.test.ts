import { describe, expect, it } from 'vitest'

import { describeDuplicateSpans, describeNearMiss, describeSimilarSpans, findNearMiss } from '../src/edit_near_miss.js'

// PROVENANCE: HAND-DERIVED. Every file text and old_string below is written out by hand from the rungs findNearMiss documents; the escaped forms (`\u200b` for a zero-width space, `&#91;tg]` for the `[tg]` marker) are what neutralizeFenceMarkers writes, read off src/injection_scan.ts (escapeHiddenCharacters and BRACKET_ESCAPES).
function advice(fileText: string, oldString: string): string {
  const miss = findNearMiss(fileText, oldString)
  expect(miss).not.toBeNull()
  const out = describeNearMiss(fileText, 'f.ts', miss as NonNullable<typeof miss>)
  expect(out).not.toBeNull()
  return out as string
}

describe('describeNearMiss says when the printed line holds more than the match', () => {
  it('names text after the match (a trailing comment) on a multi-line match', () => {
    const out = advice('a = 1;\nb = 2; // note\n', 'a = 1; \nb = 2;')
    expect(out).toContain('hold more text than old_string matched (after it)')
    expect(out).toContain('new_string must keep it')
  })

  it('names text after the match on a one-line match', () => {
    const out = advice('say("hi"); // c\n', 'say(\u201chi\u201d);')
    expect(out).toContain('hold more text than old_string matched (after it)')
  })

  it('names leading indentation the match lacks', () => {
    const out = advice('  a = 1;\n  b = 2;\n', 'a = 1;\nb = 2;')
    expect(out).toContain('hold more text than old_string matched (before it)')
  })

  it('keeps the present wording for a whole-line match', () => {
    const out = advice('x  \ny\n', 'x\ny')
    expect(out).not.toContain('more text')
    expect(out).toContain('Copy the on-disk text below into old_string exactly:')
  })
})

describe('the fenced text may differ from the file, and the advice then says so', () => {
  it('a zero-width character: names the lines, tells the model to read them, drops "exactly"', () => {
    const out = advice('foo\u200b(1);  \nbar\n', 'foo\u200b(1);\nbar')
    expect(out).toContain('lines 1-2')
    expect(out).toMatch(/read lines 1-2/i)
    expect(out).not.toContain('exactly')
    expect(out).not.toContain('\u200b')
  })

  it('the [tg] marker: escaped in the fence, so the advice sends the model to read the line', () => {
    const out = advice('[tg] hello  \nz\n', '[tg] hello\nz')
    expect(out).toContain('&#91;tg]')
    expect(out).not.toContain('[tg]')
    expect(out).toMatch(/read lines 1-2/i)
    expect(out).not.toContain('exactly')
  })

  it('an ordinary span keeps the present wording', () => {
    const out = advice('x  \ny\n', 'x\ny')
    expect(out).toContain('exactly')
    expect(out).not.toMatch(/read line/i)
  })

  it('duplicate spans: a flagged span names its lines and drops "exactly"; an ordinary one keeps it', () => {
    const plain = describeDuplicateSpans('a\nb\na\nb\n', 'f.ts', [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }])
    expect(plain).toContain('exactly')
    const flagged = describeDuplicateSpans('[tg]\nb\n[tg]\nb\n', 'f.ts', [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }])
    expect(flagged).not.toContain('exactly')
    expect(flagged).not.toContain('[tg]')
    expect(flagged).toMatch(/read lines? 1/i)
  })

  it('similar spans: a flagged span names its lines and drops "exactly"; an ordinary one keeps it', () => {
    const plain = describeSimilarSpans('const value = compute(1);\nnext\n', 'f.ts', [1], 1)
    expect(plain).toContain('exactly')
    const flagged = describeSimilarSpans('const v\u200b = compute(1);\nnext\n', 'f.ts', [1], 1)
    expect(flagged).not.toContain('exactly')
    expect(flagged).not.toContain('\u200b')
    expect(flagged).toMatch(/read line 1/i)
  })

  it('several near-miss places: a flagged one drops "exactly"', () => {
    const file = '[tg] x  \n--\n[tg] x  \n'
    const out = advice(file, '[tg] x\n')
    expect(out).not.toContain('exactly')
    expect(out).toMatch(/read lines? 1/i)
  })
})

// PROVENANCE: HAND-DERIVED. AKIAIOSFODNN7EXAMPLE is AWS's documented example access key id, the value tests/edit_near_miss.test.ts already treats as a credential; the file texts are written out by hand.
const KEY = 'AKIAIOSFODNN7EXAMPLE'

describe('a line masked by redaction is not offered for copying', () => {
  it('one near miss: names the masked line, says it cannot be copied, never says "exactly"', () => {
    const out = advice(`KEY = "${KEY}"  \nnext\n`, `KEY = "${KEY}"\nnext`)
    expect(out).not.toContain(KEY)
    expect(out).not.toContain('exactly')
    expect(out).toMatch(/lines 1-2[^\n]*cannot be copied/i)
  })

  it('duplicate spans: names the masked lines and drops "exactly"', () => {
    const out = describeDuplicateSpans(`k = "${KEY}"\nb\nk = "${KEY}"\nb\n`, 'f.ts', [{ startLine: 1, endLine: 1 }, { startLine: 3, endLine: 3 }]) as string
    expect(out).not.toContain(KEY)
    expect(out).not.toContain('exactly')
    expect(out).toMatch(/cannot be copied/i)
    expect(out).toMatch(/lines 1-3|line 1/)
  })

  it('similar spans: names the masked line and drops "exactly"', () => {
    const out = describeSimilarSpans(`const k = "${KEY}";\nnext\n`, 'f.ts', [1], 1) as string
    expect(out).not.toContain(KEY)
    expect(out).not.toContain('exactly')
    expect(out).toMatch(/line 1[^\n]*cannot be copied/i)
  })

  it('several near-miss places: a masked place drops "exactly"', () => {
    const out = advice(`k = "${KEY}"  \n--\nk = "${KEY}"  \n`, `k = "${KEY}"\n`)
    expect(out).not.toContain(KEY)
    expect(out).not.toContain('exactly')
    expect(out).toMatch(/cannot be copied/i)
  })

  it('an unmasked line keeps the present wording', () => {
    expect(advice('k = 1  \nnext\n', 'k = 1\nnext')).toContain('exactly')
  })
})
