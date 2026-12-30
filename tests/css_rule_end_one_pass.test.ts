// Fixtures: HAND-DERIVED from CSS brace nesting (a rule ends at the brace that closes its own opening brace); the reference scan below is written independently of the code.
import { describe, expect, it } from 'vitest'

import { ruleEndIdx } from '../src/parser_structured.js'

/** Reads of the line array are the unit of work: a Proxy counts every numeric index read. */
function counted(lines: string[]): { lines: string[]; reads: () => number } {
  let reads = 0
  const proxy = new Proxy(lines, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  return { lines: proxy, reads: () => reads }
}

/** Naive reference: count braces from the opening brace and stop where the depth returns to zero. */
function reference(lines: readonly string[], startIdx: number, braceCol: number): number {
  let depth = 0
  for (let i = startIdx; i < lines.length; i++) {
    const text = lines[i] ?? ''
    for (let c = i === startIdx ? braceCol : 0; c < text.length; c++) {
      if (text[c] === '{') depth++
      else if (text[c] === '}' && --depth === 0) return i
    }
  }
  return startIdx
}

describe('ruleEndIdx work', () => {
  it('reads each line a bounded number of times over a run of unclosed rules', () => {
    const n = 2000
    const src = Array.from({ length: n }, (_, i) => `.a${i} {`)
    const c = counted(src)
    for (let i = 0; i < n; i++) expect(ruleEndIdx(c.lines, i, src[i]!.indexOf('{'))).toBe(i)
    expect(c.reads()).toBeLessThan(n * 20)
  })

  it('reads each line a bounded number of times over deeply nested closed rules', () => {
    const n = 1000
    const src = [...Array.from({ length: n }, (_, i) => `.a${i} {`), ...Array.from({ length: n }, () => '}')]
    const c = counted(src)
    for (let i = 0; i < n; i++) expect(ruleEndIdx(c.lines, i, src[i]!.indexOf('{'))).toBe(2 * n - 1 - i)
    expect(c.reads()).toBeLessThan(src.length * 20)
  })

  it('agrees with the reference scan on 500 generated inputs, at every brace and at a column that holds no brace', () => {
    let seed = 987
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const pool = ['.a {', '}', '.b { color: red }', '{', '', 'color: red;', '} .w {', '{{', '}}', '  .y:hover {', '.q } .r {']
    for (let k = 0; k < 500; k++) {
      const lines = Array.from({ length: 1 + rnd(30) }, () => pool[rnd(pool.length)]!)
      for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!
        for (let col = 0; col <= text.length; col++) expect(ruleEndIdx(lines, i, col)).toBe(reference(lines, i, col))
      }
    }
  })

  it('still returns the opening line for a rule that never closes, and the closing line for one that does', () => {
    expect(ruleEndIdx(['.a {', '.b {', '}'], 0, 3)).toBe(0)
    expect(ruleEndIdx(['.a {', '.b {', '}'], 1, 3)).toBe(2)
    expect(ruleEndIdx(['.a { x', ' y', '}'], 0, 3)).toBe(2)
  })
})
