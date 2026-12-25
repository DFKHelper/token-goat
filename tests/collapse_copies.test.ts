/** Identical snippet text in different files (vendored or duplicated code) collapses to one result that carries a copy count. Provenance: HAND-DERIVED. The hit lists are written from the rule itself (byte-identical preview across distinct paths), not from the implementation's matcher. */

import { describe, expect, it } from 'vitest'

import { fuseChannelHits } from '../src/search/rrf.js'
import { formatSearchText } from '../src/search/search_cli.js'
import type { ChannelHit, SearchChannel } from '../src/search/types.js'

function textHit(filePath: string, preview: string, lineStart = 3, rank = 1): ChannelHit {
  return { channel: 'text', filePath, lineStart, lineEnd: lineStart, preview, rank }
}

function headingHit(filePath: string, title: string, rank = 1): ChannelHit {
  return { channel: 'heading', filePath, name: title, kind: 'heading', lineStart: 1, lineEnd: 5, preview: title, rank }
}

function fuseText(hits: ChannelHit[]) {
  const map = new Map<SearchChannel, ChannelHit[]>()
  map.set('text', hits)
  return fuseChannelHits(map, { limit: 50 })
}

const SNIPPET = 'const answer = compute(42);'

describe('search fusion collapses identical copies across files', () => {
  it('gives two identical copies in different files one result with a +1 copies note', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET), textHit('vendor/b.ts', SNIPPET, 3, 2)])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.preview).toBe(`${SNIPPET} (+1 copies)`)
    expect(fused[0]?.matchPreview).toBe(`${SNIPPET} (+1 copies)`)
  })

  it('gives three identical copies one result with a +2 copies note', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET), textHit('vendor/b.ts', SNIPPET, 3, 2), textHit('vendor/c.ts', SNIPPET, 3, 3)])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.preview).toBe(`${SNIPPET} (+2 copies)`)
  })

  it('does not collapse near-identical text that differs by one character', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET), textHit('vendor/b.ts', 'const answer = compute(43);', 3, 2)])
    expect(fused).toHaveLength(2)
    expect(fused.map((r) => r.preview).sort()).toEqual([SNIPPET, 'const answer = compute(43);'])
  })

  it('leaves a single result without a copies note', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET)])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.preview).toBe(SNIPPET)
  })

  it('keeps identical lines repeated inside one file as separate results', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET, 3, 1), textHit('vendor/a.ts', SNIPPET, 40, 2)])
    expect(fused).toHaveLength(2)
    expect(fused.every((r) => r.preview === SNIPPET)).toBe(true)
  })

  it('lists every merged copy path on the kept result, in rank order', () => {
    const fused = fuseText([textHit('vendor/a.ts', SNIPPET), textHit('vendor/b.ts', SNIPPET, 3, 2), textHit('vendor/c.ts', SNIPPET, 3, 3), textHit('vendor/d.ts', SNIPPET, 3, 4)])
    expect(fused).toHaveLength(1)
    expect(fused[0]?.copyPaths).toEqual(['vendor/b.ts', 'vendor/c.ts', 'vendor/d.ts'])
  })

  it('leaves copyPaths unset on a result that absorbed no copy', () => {
    expect(fuseText([textHit('vendor/a.ts', SNIPPET)])[0]?.copyPaths).toBeUndefined()
  })

  it('does not merge headings that share only a title', () => {
    const map = new Map<SearchChannel, ChannelHit[]>()
    map.set('heading', [headingHit('docs/a.md', 'Overview'), headingHit('docs/b.md', 'Overview', 2)])
    const fused = fuseChannelHits(map, { limit: 50 })
    expect(fused).toHaveLength(2)
    expect(fused.every((r) => r.preview === 'Overview')).toBe(true)
  })

  it('names the first copy paths in the text output and counts the rest', () => {
    const fused = fuseText([
      textHit('vendor/a.ts', SNIPPET),
      textHit('vendor/b.ts', SNIPPET, 3, 2),
      textHit('vendor/c.ts', SNIPPET, 3, 3),
      textHit('vendor/d.ts', SNIPPET, 3, 4),
      textHit('vendor/e.ts', SNIPPET, 3, 5),
      textHit('vendor/f.ts', SNIPPET, 3, 6),
    ])
    const text = formatSearchText({ query: 'answer', durationMs: 1, totalHits: fused.length, activeChannels: ['text'], channelCounts: { symbol: 0, heading: 0, text: 6, semantic: 0 }, results: fused })
    expect(text.split('\n').slice(1)).toEqual([
      '1. vendor/a.ts:3 text',
      `   ${SNIPPET} (+5 copies)`,
      '   also in vendor/b.ts, vendor/c.ts, vendor/d.ts and 2 more',
    ])
  })
})
