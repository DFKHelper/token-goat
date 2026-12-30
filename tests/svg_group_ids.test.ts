/** The layer list in the SVG read advisory: ordinary files give the answer the old pattern gave, and a hostile file with many unclosed group tags finishes. Provenance: HAND-DERIVED. The old pattern, `/<g[^>]*\bid=["']([^"']+)["']/gi`, is copied in as the oracle; the inputs are written by hand or drawn from a seeded generator, not from the implementation. */
import { describe, expect, it } from 'vitest'

import { findGroupIds, handleSvg } from '../src/hints/file_type_handler.js'

function oldGroupIds(content: string): string[] {
  const ids: string[] = []
  const re = /<g[^>]*\bid=["']([^"']+)["']/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null && ids.length < 10) if (m[1]) ids.push(m[1])
  return ids
}

const ORDINARY = [
  '<svg><g id="a"><path d="M0 0"/></g><g id="b"></g></svg>',
  "<svg><g id='single'/></svg>",
  '<svg><G ID="Upper"></G></svg>',
  '<svg><g class="x" id="late" opacity="1"></g></svg>',
  '<svg><g\n  id="across"\n  class="y">\n</g></svg>',
  '<svg><g id="first" id="second"></g></svg>',
  '<svg><g></g><g class="none"></g></svg>',
  '<svg><glyph id="glyph1"/><g-x id="dash"/></svg>',
  '<svg><g data-id="dd"></g><g xid="no"></g></svg>',
  '<svg><g class="a>b" id="after-gt"></g></svg>',
  '<svg><g id="has>gt"></g></svg>',
  '<svg><g id="unclosed"',
  '<svg><g id=nope><g id="yes"></g></svg>',
  '<svg><g <g id="nested"></g></svg>',
  `<svg>${Array.from({ length: 14 }, (_, i) => `<g id="n${i}"></g>`).join('')}</svg>`,
  '<svg><g id=\'q"uote\'></g></svg>',
  '<svg><g id="xid=" foo"></g></svg>',
  '',
  '<g',
  '<g id=',
  '<g id="',
]

describe('findGroupIds', () => {
  it.each(ORDINARY.map((s, i) => [i, s] as const))('row %i gives the answer the old pattern gave', (_i, content) => {
    expect(findGroupIds(content, 10)).toEqual(oldGroupIds(content))
  })

  it('gives the old answer on 4000 generated inputs', () => {
    let seed = 0x9e3779b9
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pieces = ['<g', '<G', ' ', 'id=', 'ID=', '"', "'", 'a', 'b', '>', '\n', '-', '_', 'xid=', 'class=', '<g ', '/>']
    for (let n = 0; n < 4000; n++) {
      let s = ''
      const len = Math.floor(next() * 14)
      for (let i = 0; i < len; i++) s += pieces[Math.floor(next() * pieces.length)]
      expect(findGroupIds(s, 10), JSON.stringify(s)).toEqual(oldGroupIds(s))
    }
  })
})

describe('handleSvg on a hostile file', () => {
  // No time is asserted: the test finishes, where the old pattern needed minutes on the first shape.
  it.each([
    ['opening group tags with no closing bracket', '<g '],
    ['group ids with no quote', '<g id='],
    ['group ids with an unterminated quote', '<g id="'],
    ['group tags that each hold an id before no bracket', '<g id="a" '],
  ])('answers %s in a 2 MiB file', (_label, unit) => {
    const content = '<svg>'.concat(unit.repeat(Math.floor((2 * 1024 * 1024) / unit.length)))
    const result = handleSvg('hostile.svg', content)
    expect(result.shouldBlock).toBe(true)
    expect(result.message).toContain('Large SVG')
  })
})
