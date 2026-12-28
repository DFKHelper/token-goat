// truncateMiddleSmart fills the line budget the caller gave: one error word no longer shrinks 200 lines to 25, the result never passes the budget, and each omission note names the true count.
//
// Provenance: HAND-DERIVED. Line counts are computed from the inputs here, independently of the code: a note reads `--- N lines omitted ---` and N must equal the lines missing between its neighbours.

import { describe, expect, it } from 'vitest'
import { truncateMiddleSmart } from '../src/tool_filters/helpers.js'

const NOTE_RE = /^--- (\d+) lines omitted ---$/

function plain(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `row ${i + 1} ok`)
}

/** Input lines kept plus the lines every note says were omitted must equal the input length, and every note must sit exactly over the lines it names. */
function expectTrueNotes(input: string[], out: string[]): void {
  let kept = 0
  let omitted = 0
  let pos = -1
  for (const line of out) {
    const m = NOTE_RE.exec(line)
    if (m) {
      omitted += Number(m[1])
      pos += Number(m[1])
    } else {
      kept++
      pos++
      expect(input[pos], `output line ${line} is not input line ${pos + 1}`).toBe(line)
    }
  }
  expect(kept + omitted).toBe(input.length)
}

describe('truncateMiddleSmart uses the whole budget', () => {
  it('keeps a budget of 200 lines for a 1000-line input with no error word', () => {
    const input = plain(1000)
    const out = truncateMiddleSmart(input, 200)
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out[0]).toBe('row 1 ok')
    expect(out[out.length - 1]).toBe('row 1000 ok')
    expectTrueNotes(input, out)
  })

  it('fills the budget when one line holds an error word, and gives the spare lines to the tail first', () => {
    const input = plain(1000)
    input[499] = 'ERROR: disk full'
    const out = truncateMiddleSmart(input, 200)
    expect(out).toHaveLength(200)
    expect(out).toContain('ERROR: disk full')
    expect(out[out.length - 1]).toBe('row 1000 ok')
    expect(out).toContain('row 1000 ok')
    // the head stays at its 10 lines because the tail took the spare lines
    expect(out[9]).toBe('row 10 ok')
    expect(NOTE_RE.test(out[10]!)).toBe(true)
    expect(out.filter((l) => l.startsWith('row ')).length).toBeGreaterThan(150)
    expectTrueNotes(input, out)
  })

  it('stays inside the budget with many error words in one block', () => {
    const input = plain(1000)
    for (let i = 400; i < 700; i++) input[i] = `ERROR: item ${i} failed`
    const out = truncateMiddleSmart(input, 200)
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out.length).toBeGreaterThan(190)
    expect(out).toContain('ERROR: item 400 failed')
    expect(out).toContain('ERROR: item 699 failed')
    expectTrueNotes(input, out)
  })

  it('stays inside the budget with error words spread over the whole text and keeps both ends', () => {
    const input = plain(2000)
    for (let i = 50; i < 2000; i += 20) input[i] = `ERROR: step ${i} failed`
    const out = truncateMiddleSmart(input, 200)
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out.length).toBeGreaterThan(190)
    expect(out).toContain('row 1 ok')
    expect(out).toContain('row 2000 ok')
    expect(out).toContain('ERROR: step 50 failed')
    expect(out).toContain('ERROR: step 1990 failed')
    expectTrueNotes(input, out)
  })

  it('cuts an input just over the budget to the budget with one true note', () => {
    const input = plain(201)
    input[100] = 'ERROR: boom'
    const out = truncateMiddleSmart(input, 200)
    expect(out).toHaveLength(200)
    expect(out).toContain('ERROR: boom')
    expect(out.filter((l) => NOTE_RE.test(l))).toEqual(['--- 2 lines omitted ---'])
    expectTrueNotes(input, out)
  })

  it('returns an input within the budget unchanged', () => {
    const input = plain(200)
    expect(truncateMiddleSmart(input, 200)).toBe(input)
  })
})
