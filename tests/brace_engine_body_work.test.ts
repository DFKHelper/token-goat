/** The brace-language engine builds each symbol's body text within one file-wide budget, so deeply nested symbols do not each re-join the text inside them. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractGroovy } from '../src/languages/groovy.js'
import { SPAN_BODY_TOTAL_CHARS } from '../src/languages/span_collector.js'

afterEach(() => {
  vi.restoreAllMocks()
})

// HAND-DERIVED: n classes opened one inside the other on their own lines, then n closing braces; class i spans lines i..2n-i, so the bodies repeat the inner text and add up to about n squared lines.
const nestedClasses = (n: number): string => Array.from({ length: n }, (_, i) => `class C${i} {\n`).join('') + '}\n'.repeat(n)

function charsJoined(run: () => void): number {
  let total = 0
  const original = Array.prototype.join
  vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: unknown[], separator?: string) {
    const out = original.call(this, separator)
    total += out.length
    return out
  })
  run()
  return total
}

describe('a brace language with deeply nested symbols', () => {
  it('builds no more body text than the file-wide budget', () => {
    const source = nestedClasses(3000)
    expect(charsJoined(() => extractGroovy(source, 'deep.groovy'))).toBeLessThanOrEqual(SPAN_BODY_TOTAL_CHARS + 1_000_000)
  })

  it('still lists every nested symbol with its span', () => {
    const { symbols } = extractGroovy(nestedClasses(50), 'deep.groovy')
    expect(symbols).toHaveLength(50)
    expect(symbols[0]).toMatchObject({ name: 'C0', lineStart: 1, lineEnd: 100 })
    expect(symbols[49]).toMatchObject({ name: 'C49', lineStart: 50, lineEnd: 51 })
  })

  it('keeps the text of a body inside the budget, joined with newlines', () => {
    const { symbols } = extractGroovy('class A {\n  def m() { }\n}\n', 'small.groovy')
    expect(symbols.find((s) => s.name === 'A')?.body).toBe('class A {\n  def m() { }\n}')
  })
})
