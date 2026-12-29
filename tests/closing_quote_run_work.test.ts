import { describe, it, expect } from 'vitest'

import { closingQuoteRunEnd } from '../src/languages/common.js'
import { parseFixture } from './helpers/parse-fixture.js'

// Provenance: HAND-DERIVED from the Dart language specification's rule that a triple-quoted string ends at the first three closing quotes (dart.dev/language/built-in-types#strings); the read counts are computed from the function's own contract, not copied from its output.
function countingText(length: number, quote: string): { text: string; reads: () => number } {
  let reads = 0
  const target = { length }
  const text = new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return t.length
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        reads++
        return Number(prop) < length ? quote : undefined
      }
      return undefined
    },
  }) as unknown as string
  return { text, reads: () => reads }
}

describe('closingQuoteRunEnd reads a long run of quotes once', () => {
  it("'first' stops after the delimiter length, whatever the run is", () => {
    const { text, reads } = countingText(100_000, "'")
    expect(closingQuoteRunEnd(text, 3, "'", 3, 'first')).toBe(6)
    // Three quotes of the closer plus the one that proves the run is long enough: a small constant, not 100,000.
    expect(reads()).toBeLessThanOrEqual(8)
  })

  it("'last' still takes the whole run, in one pass", () => {
    const { text, reads } = countingText(1_000, "'")
    expect(closingQuoteRunEnd(text, 3, "'", 3, 'last')).toBe(1_000)
    expect(reads()).toBeLessThanOrEqual(1_010)
  })

  it('a Dart line made only of quotes is stored, and its next member is kept', async () => {
    const line = '  String a() => ' + "'".repeat(2_000) + ';'
    const { symbols } = await parseFixture('q.dart', ['class A {', line, '  int b() => 1;', '}', ''].join('\n'))
    const b = symbols.find((s) => s.name === 'b')
    expect([b?.lineStart, b?.lineEnd]).toEqual([3, 3])
  })
})
