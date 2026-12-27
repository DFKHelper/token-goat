// Provenance: HAND-DERIVED. The graphs are built here from their shape (a ring, and a chain of two-node layers that leads nowhere), and the expectations come from counting node expansions through a Map that counts its own reads, never from the clock.
/** findCyclesCapped walks a strongly connected component without recursion and with a work budget: a ring of tens of thousands of nodes neither overflows the stack, and a component with exponentially many simple paths but few cycles stops at the budget and says it was cut. */
import { describe, expect, it } from 'vitest'

import { findCyclesCapped } from '../src/graph_traversal.js'

/** A Map that counts each `get`, the one read the cycle walk makes per node it expands. */
class CountingGraph extends Map<string, string[]> {
  gets = 0
  override get(key: string): string[] | undefined {
    this.gets++
    return super.get(key)
  }
}

describe('findCyclesCapped bounds', () => {
  it('finds the one cycle of a 20000-node ring without overflowing the stack', () => {
    const n = 20000
    const g = new CountingGraph()
    for (let i = 0; i < n; i++) g.set(`n${i}`, [`n${(i + 1) % n}`])
    const result = findCyclesCapped(g)
    expect(result.cycles, 'the ring is one cycle').toHaveLength(1)
    expect(result.cycles[0]!.length, 'the cycle names every node once and closes').toBe(n + 1)
  })

  it('stops a component with exponentially many paths at the expansion budget and marks the result truncated', () => {
    // s <-> a closes one cycle; behind a hangs a chain of two-node layers (2^LAYERS simple paths) that ends in z, whose only edge returns to a (on the walk's stack), so those paths add no cycle.
    const layers = 22
    const g = new CountingGraph()
    // Insertion order fixes where the component pass starts: 's' comes out first, so the trap is walked before any start that would close cycles through it.
    for (let i = 0; i < layers; i++) {
      const next = i + 1 < layers ? [`l${i + 1}x`, `l${i + 1}y`] : ['z']
      g.set(`l${i}x`, next)
      g.set(`l${i}y`, next)
    }
    g.set('z', ['a'])
    g.set('a', ['l0x', 'l0y', 's'])
    g.set('s', ['a'])
    g.gets = 0
    const result = findCyclesCapped(g)
    expect(result.truncated, 'the budget was hit, so the result says it is partial').toBe(true)
    expect(g.gets, 'node expansions stay within a few hundred thousand, far under the 4 million paths').toBeLessThanOrEqual(500_000)
  })

  it('keeps truncated=false for a small graph that finishes inside the budget', () => {
    const g = new Map<string, string[]>([['a', ['b']], ['b', ['a']]])
    const result = findCyclesCapped(g)
    expect(result.truncated).toBe(false)
    expect(result.cycles).toHaveLength(1)
  })
})
