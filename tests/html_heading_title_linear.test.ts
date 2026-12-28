import { describe, expect, it } from 'vitest'
import { findHtmlHeadingMatches, maskHtmlNoise, replaceTags } from '../src/languages/common.js'
import { findPageTitle } from '../src/hints/file_type_handler.js'

// Provenance: HAND-DERIVED. oldHeadings and oldTitle are the patterns of src/languages/common.ts::findHtmlHeadingMatches and of the two title reads in src/hints/file_type_handler.ts before the single-pass rewrite (4d109cb71), copied verbatim; the fuzz rows hold the rewrite to their answers on random pages built from well-formed and broken tags.
function oldHeadings(content: string): Array<[number, string, number, string]> {
  const masked = maskHtmlNoise(content)
  const out: Array<[number, string, number, string]> = []
  const closers: number[][] = [[], [], [], [], [], [], []]
  for (const c of masked.matchAll(/<\/h([1-6])>/gi)) closers[Number(c[1])]?.push(c.index ?? 0)
  const next: number[] = [0, 0, 0, 0, 0, 0, 0]
  const open = /<h([1-6])[^>]*>/gi
  for (let m = open.exec(masked); m !== null; m = open.exec(masked)) {
    const level = Number(m[1])
    const list = closers[level] ?? []
    const bodyStart = m.index + m[0].length
    let k = next[level] ?? 0
    while (k < list.length && (list[k] ?? 0) < bodyStart) k++
    next[level] = k
    const closeAt = list[k]
    if (closeAt === undefined) {
      open.lastIndex = m.index + 1
      continue
    }
    const end = closeAt + 5
    out.push([level, masked.slice(bodyStart, closeAt).replace(/<[^>]+>/g, '').trim(), m.index, masked.slice(m.index, end)])
    open.lastIndex = end
  }
  return out
}

function oldTitle(content: string): string | undefined {
  return content.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim()
}

function readHeadings(content: string): Array<[number, string, number, string]> {
  return findHtmlHeadingMatches(content).map((h) => [h.level, h.heading, h.offset, h.tag])
}

function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fuzz(tokens: readonly string[], seed: number, count: number, maxTokens: number): string[] {
  const rand = rng(seed)
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let s = ''
    const len = 1 + Math.floor(rand() * maxTokens)
    for (let j = 0; j < len; j++) s += tokens[Math.floor(rand() * tokens.length)] as string
    out.push(s)
  }
  return out
}

describe('replaceTags', () => {
  // Provenance: HAND-DERIVED from the pattern `<[^>]+>`: a run from `<` to the next `>` with at least one character between; text after the last `>` holds no tag end.
  it('replaces each tag and leaves a tail with no end mark alone', () => {
    expect(replaceTags('a<b>c</b>d', '')).toBe('acd')
    expect(replaceTags('a<b>c</b>d', ' ')).toBe('a c d')
    expect(replaceTags('x <> y', ' ')).toBe('x <> y')
    expect(replaceTags('a <<b>> c', '')).toBe('a > c')
    expect(replaceTags('one <b two', ' ')).toBe('one <b two')
    expect(replaceTags('<p>x</p><div class="x', ' ')).toBe(' x <div class="x')
    expect(replaceTags('no tags', ' ')).toBe('no tags')
  })
})

describe('headings are read in one pass', () => {
  // Provenance: HAND-DERIVED from the page text; the expected values were first taken from the old code.
  it('reads ordinary pages as the old code did', () => {
    expect(readHeadings('<h1>Title</h1>\n<h2>Sub</h2>')).toEqual([[1, 'Title', 0, '<h1>Title</h1>'], [2, 'Sub', 15, '<h2>Sub</h2>']])
    expect(readHeadings('<h2 id="a" class=\'b\'>With attrs</h2>')).toEqual([[2, 'With attrs', 0, '<h2 id="a" class=\'b\'>With attrs</h2>']])
    expect(readHeadings('<h3>One <em>two <b>three</b></em></h3>')).toEqual([[3, 'One two three', 0, '<h3>One <em>two <b>three</b></em></h3>']])
    expect(readHeadings('<H1>Up</H1> <h2>Mixed</H2>')).toEqual([[1, 'Up', 0, '<H1>Up</H1>'], [2, 'Mixed', 12, '<h2>Mixed</H2>']])
    expect(readHeadings('<h1>\n  Split\n  over lines\n</h1>')).toEqual([[1, 'Split\n  over lines', 0, '<h1>\n  Split\n  over lines\n</h1>']])
    expect(readHeadings('<!-- <h1>hidden</h1> --><h2>shown</h2>')).toEqual([[2, 'shown', 24, '<h2>shown</h2>']])
    expect(readHeadings('<h1>never closed <h2>closed</h2>')).toEqual([[2, 'closed', 17, '<h2>closed</h2>']])
    expect(readHeadings('<h1>a</h2> <h3>b</h3>')).toEqual([[3, 'b', 11, '<h3>b</h3>']])
    expect(readHeadings('<h2 class="x')).toEqual([])
  })

  it('agrees with the old code on random small pages', () => {
    const tokens = ['<h1>', '</h1>', '<h2 class="a">', '</h2>', '<H3>', '</H3>', '<h1 ', '<h2', '<h4>', '</h4>', 'text', ' ', '\n', '<', '>', '<b>', '</b>', '<b', '<hr>', '<h7>', '<!-- ', ' -->', '<script>', '</script>', '<![CDATA[', ']]>', '"']
    for (const page of fuzz(tokens, 20261228, 6000, 14)) {
      expect(readHeadings(page), JSON.stringify(page)).toEqual(oldHeadings(page))
    }
  })

  // Each shape is repeated to a size at which the old patterns need more than the 60 s a row is given (measured at 80,000 characters: 1476 and 371 ms); no clock is read.
  it('finishes on one heading whose body is a run of <', () => {
    const body = '<'.repeat(600_000)
    expect(readHeadings(`<h1>${body}</h1>`)).toEqual([[1, body, 0, `<h1>${body}</h1>`]])
  })

  it('finishes on <h1 repeated with no >', () => {
    expect(readHeadings('<h1 '.repeat(260_000))).toEqual([])
  })

  it('finishes on <h1 repeated and ended by one >', () => {
    expect(readHeadings(`${'<h1 '.repeat(500_000)}>`)).toEqual([])
  })
})

describe('the page title is read in one pass', () => {
  it('reads ordinary pages as the old code did', () => {
    for (const page of ['<title>Home</title>', '<TITLE lang="en"> Spaced </TITLE>', '<head><title>One</title><title>Two</title></head>', '<title></title>', '<title>a <b> c</title>', '<title>open', '<titlefoo>Odd</title>', 'none']) {
      expect(findPageTitle(page), page).toBe(oldTitle(page))
    }
    expect(findPageTitle('<title>Home</title>')).toBe('Home')
    expect(findPageTitle('<title a="1"> Spaced </title>')).toBe('Spaced')
    expect(findPageTitle('<title>x<title>Real</title>')).toBe('Real')
  })

  it('agrees with the old code on random small pages', () => {
    const tokens = ['<title>', '</title>', '<TITLE x="1">', '</TITLE >', '<title ', '<title', 'text', ' ', '\n', '<', '>', '<b>', '"', 'é']
    for (const page of fuzz(tokens, 4242, 6000, 12)) {
      expect(findPageTitle(page), JSON.stringify(page)).toBe(oldTitle(page))
    }
  })

  it('finishes on <title repeated with no >', () => {
    expect(findPageTitle('<title '.repeat(210_000))).toBeUndefined()
  })

  it('finishes on <title repeated and ended by one > and a long text', () => {
    expect(findPageTitle(`${'<title '.repeat(100_000)}>${'a'.repeat(900_000)}`)).toBeUndefined()
  })
})
