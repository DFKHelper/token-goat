import { afterEach, describe, expect, it } from 'vitest'
import { extractAbl } from '../src/languages/abl.js'
import { extractNix } from '../src/languages/nix.js'
import { SYMBOL_BODY_CHAR_CAP } from '../src/constants.js'

// Provenance: HAND-DERIVED. Nix sources follow the manual's `let ... in` and bracket rules; ABL sources follow the PROCEDURE ... END PROCEDURE block rule. Expected lines are counted by hand from the strings below.

// The most body text one file may store across all its spans, in characters.
const SPAN_BODY_TOTAL_CHARS = 8 * 1024 * 1024
const realPush = Array.prototype.push

afterEach(() => {
  Array.prototype.push = realPush
})

/** Counts reads of `kind` on every open-frame record the Nix scan pushes, as a measure of how often it looks at frames already open. */
function frameReads(run: () => void): number {
  let reads = 0
  Array.prototype.push = function (this: unknown[], ...items: unknown[]): number {
    const wrapped = items.map((item) => {
      if (typeof item === 'object' && item !== null && 'kind' in item && !('name' in item)) {
        return new Proxy(item, {
          get(target, key, receiver) {
            if (key === 'kind') reads++
            return Reflect.get(target, key, receiver)
          },
        })
      }
      return item
    })
    return realPush.apply(this, wrapped)
  }
  try {
    run()
  } finally {
    Array.prototype.push = realPush
  }
  return reads
}

describe('extractNix frame lookup', () => {
  const depth = 1500
  it('looks at each open frame a bounded number of times when many `in` follow many open braces', () => {
    const src = '{\n'.repeat(depth) + 'in\n'.repeat(depth)
    const reads = frameReads(() => extractNix(src, 'a.nix'))
    expect(reads, 'reads of an open frame record').toBeLessThan(20 * (2 * depth + 1))
  })

  it('looks at each open frame a bounded number of times when many `}` follow many open lets', () => {
    const src = 'let\n'.repeat(depth) + '}\n'.repeat(depth)
    const reads = frameReads(() => extractNix(src, 'a.nix'))
    expect(reads, 'reads of an open frame record').toBeLessThan(20 * (2 * depth + 1))
  })

  it('still ends a binding at the closer of its own bracket and ignores a stray closer', () => {
    const src = ['let', '  a = {', '    b = 1;', '  };', '  c = 2;', 'in a', '}', 'in'].join('\n')
    const byName = new Map(extractNix(src, 'a.nix').map((s) => [s.name, s]))
    expect(byName.get('a')?.lineEnd).toBe(4)
    expect(byName.get('c')?.lineEnd).toBe(5)
  })

  it('closes the frames above a `let` at its `in`, so a later `}` finds only what is still open', () => {
    const src = ['{', '  x = let', '    y = {', '      z = 1;', '    };', '  in y;', '  w = 2;', '}'].join('\n')
    const byName = new Map(extractNix(src, 'a.nix').map((s) => [s.name, s]))
    expect(byName.get('x')?.lineEnd).toBe(6)
    expect(byName.get('w')?.lineEnd).toBe(7)
  })
})

describe('SpanCollector bodies', () => {
  it('stores no more body text than the total budget when procedures nest deeply', () => {
    const depth = 2000
    const src = 'PROCEDURE p:\n'.repeat(depth) + 'END PROCEDURE.\n'.repeat(depth)
    const { symbols } = extractAbl(src, 'a.p')
    expect(symbols.length).toBe(depth)
    const total = symbols.reduce((sum, s) => sum + s.body.length, 0)
    expect(total).toBeLessThanOrEqual(SPAN_BODY_TOTAL_CHARS)
  })

  it('keeps the body of an ordinary routine and of a nested one', () => {
    const src = ['PROCEDURE outer:', '  PROCEDURE inner:', '  END PROCEDURE.', 'END PROCEDURE.'].join('\n')
    const byName = new Map(extractAbl(src, 'a.p').symbols.map((s) => [s.name, s]))
    expect(byName.get('outer')?.body).toBe(src)
    expect(byName.get('inner')?.body).toBe(['  PROCEDURE inner:', '  END PROCEDURE.'].join('\n'))
  })

  it('stores an empty body for a span past the per-symbol cap and a whole one at the cap', () => {
    const filler = (n: number): string => 'x'.repeat(n)
    const head = 'PROCEDURE p:\n'
    const tail = '\nEND PROCEDURE.'
    const exact = head + filler(SYMBOL_BODY_CHAR_CAP - head.length - tail.length) + tail
    const over = head + filler(SYMBOL_BODY_CHAR_CAP - head.length - tail.length + 1) + tail
    expect(exact.length).toBe(SYMBOL_BODY_CHAR_CAP)
    // One long line each, so the count is in characters and not in lines.
    expect(extractAbl(exact, 'a.p').symbols[0]?.body.length).toBe(SYMBOL_BODY_CHAR_CAP)
    expect(extractAbl(over, 'a.p').symbols[0]?.body).toBe('')
  })
})
