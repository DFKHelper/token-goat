/** A CSS rule naming N selectors on N lines stores one body for the whole rule, not N copies of it. HAND-DERIVED: sizes are computed from the generated input, independent of the extractor. */

import { describe, expect, it } from 'vitest'

import { SYMBOL_BODY_CHAR_CAP } from '../src/constants.js'
import { extractCssSymbols } from '../src/parser_structured.js'

function listRule(selectorCount: number, declarations: number): string {
  const selectors = Array.from({ length: selectorCount }, (_, i) => `.sel-${i}`).join(',\n')
  const body = Array.from({ length: declarations }, (_, i) => `  prop-${i}: value-${i};`).join('\n')
  return `${selectors} {\n${body}\n}\n`
}

describe('CSS selector fan-out', () => {
  it('stores no more than one cap of body text for a 5,000-selector rule, and still gives every selector its span', () => {
    const css = listRule(5000, 200)
    const rows = extractCssSymbols(css, 'big.css')
    expect(rows).toHaveLength(5000)
    const stored = rows.reduce((sum, r) => sum + r.body.length, 0)
    expect(stored).toBeLessThanOrEqual(SYMBOL_BODY_CHAR_CAP)
    for (const r of rows) expect(r.lineEnd).toBe(5000 + 200 + 1)
  })

  it('stores no more than one cap of body text for a 5,000-selector rule written on one line, and keeps its span', () => {
    const css = `${Array.from({ length: 5000 }, (_, i) => `.sel-${i}`).join(',')} { color: red; margin: 0 }\n`
    const rows = extractCssSymbols(css, 'oneline.css')
    expect(rows).toHaveLength(5000)
    const stored = rows.reduce((sum, r) => sum + r.body.length, 0)
    expect(stored).toBeLessThanOrEqual(SYMBOL_BODY_CHAR_CAP)
    for (const r of rows) expect([r.lineStart, r.lineEnd]).toEqual([1, 1])
  })

  it('keeps the whole rule body on each selector of an ordinary small selector list', () => {
    const css = listRule(3, 2)
    const rows = extractCssSymbols(css, 'small.css')
    expect(rows.map((r) => r.name)).toEqual(['.sel-0', '.sel-1', '.sel-2'])
    for (const [i, r] of rows.entries()) expect(r.body).toBe(css.split('\n').slice(i, 6).join('\n'))
  })
})
