/** The shell scanner orders the segments of nested substitutions without shifting the list once per substitution. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { orderInserted, scan } from '../src/unbounded_walk_scan.js'

afterEach(() => {
  vi.restoreAllMocks()
})

// HAND-DERIVED: `$(a $(a ... ))` nested n deep; each substitution closes into a segment that sits before the segments inside it, so the old scanner spliced at index 0 of a list that held every inner segment.
const nested = (n: number): string => '$(a '.repeat(n) + ')'.repeat(n)

function largestShiftedTail(run: () => void): number {
  let worst = 0
  const original = Array.prototype.splice
  vi.spyOn(Array.prototype, 'splice').mockImplementation(function (this: unknown[], ...args: [number, number, ...unknown[]]) {
    worst = Math.max(worst, this.length - args[0])
    return original.apply(this, args)
  })
  run()
  return worst
}

describe('scanning nested substitutions', () => {
  it('never shifts a long tail of segments to insert one', () => {
    expect(largestShiftedTail(() => scan(nested(2000), true, false))).toBeLessThan(64)
  })

  it('still puts each outer segment before the segments inside its substitution', () => {
    const { segments } = scan('echo $(b $(c) d) e; f', true, false)
    expect(segments.map((s) => s.words[0]!.text)).toEqual(['echo', 'b', 'c', 'f'])
  })
})

describe('orderInserted', () => {
  // The reference is the one-at-a-time insertion it replaces.
  function reference(items: string[], at: number[]): string[] {
    const out: string[] = []
    items.forEach((item, i) => out.splice(at[i]!, 0, item))
    return out
  }

  it('matches one-at-a-time insertion on random positions', () => {
    let seed = 12345
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed
    }
    for (let round = 0; round < 200; round++) {
      const n = 1 + (next() % 60)
      const items = Array.from({ length: n }, (_, i) => `s${i}`)
      const at = items.map((_, i) => next() % (i + 1))
      expect(orderInserted(items, at)).toEqual(reference(items, at))
    }
  })

  it('keeps append order when every position is the end', () => {
    expect(orderInserted(['a', 'b', 'c'], [0, 1, 2])).toEqual(['a', 'b', 'c'])
  })

  it('reads a position past the end as the end', () => {
    expect(orderInserted(['a', 'b'], [5, 9])).toEqual(['a', 'b'])
  })
})
