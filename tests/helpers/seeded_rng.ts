/** A mulberry32 pseudo-random generator from a 32-bit seed, so a randomized test can name the seed that failed and replay it. Provenance: HAND-DERIVED; the first five uint32 outputs of seed 1 pinned in tests/kill_paths_randomized.test.ts (2693262067, 11749833, 2265367787, 4213581821, 4159151403) come from a scratch script that ran the published algorithm independently of this file. */

export interface SeededRng {
  /** The next raw 32-bit unsigned output. */
  readonly u32: () => number
  /** An integer in [0, n); n must be a positive integer. */
  readonly int: (n: number) => number
  /** One element of a non-empty array. */
  readonly pick: <T>(items: readonly T[]) => T
  /** True with probability p (0 never, 1 always). */
  readonly bool: (p: number) => boolean
}

export function seededRng(seed: number): SeededRng {
  let state = seed | 0
  const u32 = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
  const int = (n: number): number => {
    if (!Number.isInteger(n) || n <= 0) throw new RangeError(`int(n) needs a positive integer, got ${n}`)
    return Math.floor((u32() / 4294967296) * n)
  }
  return {
    u32,
    int,
    pick: <T>(items: readonly T[]): T => {
      if (items.length === 0) throw new RangeError('pick() needs a non-empty array')
      return items[int(items.length)] as T
    },
    bool: (p: number): boolean => u32() / 4294967296 < p,
  }
}
