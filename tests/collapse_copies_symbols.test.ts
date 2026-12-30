/** Symbol rows fold only when they are copies of one symbol: the same name, the same preview. Provenance: HAND-DERIVED. The hit lists are written from the rule (one doc comment on two different functions is not a copy), not from the implementation's matcher. */

import { describe, expect, it } from 'vitest'

import { fuseChannelHits } from '../src/search/rrf.js'
import type { ChannelHit, SearchChannel } from '../src/search/types.js'

const DOC = 'Parses the input and returns the first token.'

function symbolHit(filePath: string, name: string, preview: string, rank: number): ChannelHit {
  return { channel: 'symbol', filePath, name, kind: 'function', lineStart: 3, lineEnd: 9, preview, rank }
}

function fuseSymbols(hits: ChannelHit[]) {
  const map = new Map<SearchChannel, ChannelHit[]>()
  map.set('symbol', hits)
  return fuseChannelHits(map, { limit: 50 })
}

describe('search fusion folds only copies of one symbol', () => {
  it('keeps two different functions that share one doc comment as two rows', () => {
    const fused = fuseSymbols([symbolHit('src/a.ts', 'parseHead', DOC, 1), symbolHit('src/b.ts', 'parseTail', DOC, 2)])
    expect(fused.map((r) => r.name).sort()).toEqual(['parseHead', 'parseTail'])
  })

  it('still folds one function copied into three files into one row with its copies counted', () => {
    const fused = fuseSymbols([
      symbolHit('src/a.ts', 'parseHead', DOC, 1),
      symbolHit('src/b.ts', 'parseHead', DOC, 2),
      symbolHit('src/c.ts', 'parseHead', DOC, 3),
    ])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.copyPaths).toEqual(['src/b.ts', 'src/c.ts'])
    expect(fused[0]?.preview).toBe(`${DOC} (+2 copies)`)
  })
})
