/** The brace engine answers "is some enclosing brace a function" and "which container encloses this line" without walking the whole stack of open braces for each line, so a file nested thousands of levels deep costs work in proportion to its length. Provenance: the sources are HAND-DERIVED (n classes opened one inside the other); the work is counted as callbacks handed to Array.prototype.some, never timed. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractGroovy } from '../src/languages/groovy.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const nestedClasses = (n: number): string => Array.from({ length: n }, (_, i) => `class C${i} {\n`).join('') + '}\n'.repeat(n)

function someCallbacks(run: () => void): number {
  let calls = 0
  const original = Array.prototype.some
  vi.spyOn(Array.prototype, 'some').mockImplementation(function (this: unknown[], cb: (v: unknown, i: number, a: unknown[]) => unknown, thisArg?: unknown) {
    return original.call(this, (v: unknown, i: number, a: unknown[]) => {
      calls++
      return cb.call(thisArg, v, i, a)
    })
  })
  run()
  return calls
}

describe('a brace language nested thousands of levels deep', () => {
  it('hands no more than a few callbacks per line to some()', () => {
    const n = 2000
    expect(someCallbacks(() => extractGroovy(nestedClasses(n), 'deep.groovy'))).toBeLessThanOrEqual(50 * n)
  })

  it('still reports the parent of each nested class', () => {
    const { symbols } = extractGroovy(nestedClasses(5), 'deep.groovy')
    expect(symbols.map((s) => [s.name, s.parent])).toEqual([['C0', ''], ['C1', 'C0'], ['C2', 'C1'], ['C3', 'C2'], ['C4', 'C3']])
  })

  it('still reads nothing declared inside a method body as a symbol', () => {
    // HAND-DERIVED, and equal to the answer before the stack walk was replaced: B and n sit inside m's body, which has a function among its enclosing braces.
    const src = 'class A {\n  def m() {\n    class B {\n      def n() { }\n    }\n  }\n}\n'
    const { symbols } = extractGroovy(src, 'nest.groovy')
    expect(symbols.map((s) => [s.name, s.parent])).toEqual([['A', ''], ['m', 'A']])
  })
})
