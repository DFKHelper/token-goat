/** Three modules scan markdown for setext headings -- a text line underlined by a run of `=` or `-` -- and each holds its own byte-identical copy of the candidacy predicate: the symbol extractor (src/parser_structured.ts::extractMarkdownSymbols), the section header scanner (src/section_reader.ts::findMarkdownHeaders) and the read-hint outline (src/hints/markdown_hints.ts::extractMarkdownHeadings). A rule added to one -- excluding blockquotes, say, or admitting a new underline character -- would leave the other two disagreeing about where a heading is, and nothing about that disagreement is loud: `section` would cut a span the index does not name, and the hint would advertise a heading `section` cannot resolve. Folding the three copies into one shared helper is the obvious fix and is the wrong one here. parser_structured.ts, section_reader.ts and markdown_lines.ts are all in DECISION_SOURCES in scripts/parser-fingerprint.mjs, so editing any of them moves PARSER_FINGERPRINT (and, through markdown_lines.ts, EMBED_FINGERPRINT): every already-indexed file on every machine would be reparsed and re-embedded to buy a refactor with no behaviour change at all. Measured, not assumed -- the extraction was written, `npm run parser:fingerprint` moved the global digest and all 54 per-language digests, and it was reverted. This guard buys the same protection for free, because a test file is in no digest. Fixture provenance: HAND-DERIVED. The document is written against the CommonMark setext rules and the GFM table rules, and the expected verdict for each line was worked out from those rules rather than read off any of the three matchers. The assertion is cross-module agreement, so it holds whatever the shared verdict is -- it pins the three to each other, not to a transcript of one of them. */
import { describe, expect, it } from 'vitest'

import { extractMarkdownHeadings } from '../../src/hints/markdown_hints.js'
import { extractMarkdownSymbols } from '../../src/parser_structured.js'
import { findMarkdownHeaders } from '../../src/section_reader.js'

/** One case per candidacy rule the three predicates share, so a rule dropped from any single copy changes that copy's answer for at least one line here. Verified by deleting each rule from each copy in turn and watching this fail. The one exception is the `startsWith('#')` test, which is unreachable in all three -- every one of them matches and `continue`s on an ATX heading before the setext branch is entered -- so deleting it changes nothing anywhere, and line 18 below documents that rather than covering it. */
const DOC = [
  'Real Title', // 1  setext level 1
  '==========', // 2
  '', // 3
  'Sub', // 4  setext level 2
  '---', // 5
  '', // 6
  '| a | b |', // 7  table row: the rule on line 9 must not make line 8 a heading
  '|---|---|', // 8
  '| 1 | 2 |', // 9  last data row, followed by a horizontal rule
  '---', // 10
  '', // 11
  '- item', // 12 list item followed by a sibling bullet run
  '------', // 13
  '', // 14
  '1. numbered', // 15 ordered list item, same shape
  '------', // 16
  '', // 17
  '# ATX', // 18 already a heading; the underline below must not re-read it as setext
  '=====', // 19
  '', // 20
  'Fenced apart', // 21 the underline is four source lines away, not adjacent
  '```', // 22
  'code', // 23
  '```', // 24
  '=====', // 25
  '', // 26 blank line sitting directly above an underline run
  '=====', // 27
].join('\n')

/** 1-based line numbers each scanner calls a heading, restricted to lines that do not open with `#` -- that is exactly its setext verdict, in the one form all three can be compared in. */
function setextLinesFromSymbols(): number[] {
  return extractMarkdownSymbols(DOC, 'doc.md')
    .filter((s) => !s.body.startsWith('#'))
    .map((s) => s.lineStart)
    .sort((a, b) => a - b)
}

function setextLinesFromSectionReader(): number[] {
  const lines = DOC.split('\n')
  return findMarkdownHeaders(lines)
    .filter((h) => !(lines[h.index] ?? '').trimStart().startsWith('#'))
    .map((h) => h.index + 1)
    .sort((a, b) => a - b)
}

function setextLinesFromHints(): number[] {
  const lines = DOC.split('\n')
  return extractMarkdownHeadings(DOC, Infinity)
    .filter((h) => !(lines[h.lineNumber - 1] ?? '').trimStart().startsWith('#'))
    .map((h) => h.lineNumber)
    .sort((a, b) => a - b)
}

describe('the three markdown setext scanners agree', () => {
  it('reads the same lines as setext headings in all three', () => {
    const symbols = setextLinesFromSymbols()
    expect(setextLinesFromSectionReader(), 'section_reader disagrees with parser_structured').toEqual(symbols)
    expect(setextLinesFromHints(), 'markdown_hints disagrees with parser_structured').toEqual(symbols)
  })

  it('and that shared verdict is the one the markdown rules give', () => {
    // Only the two genuine setext headings. Every other underline in DOC is excluded by a rule: table row, list item, ordered list item, already-ATX, non-adjacent across a fence.
    expect(setextLinesFromSymbols()).toEqual([1, 4])
  })
})

/** Every 1-based heading line each scanner reports, ATX and setext alike. */
function allHeadingLines(doc: string): { symbols: number[]; sections: number[]; hints: number[] } {
  const asc = (xs: number[]): number[] => [...xs].sort((a, b) => a - b)
  return {
    symbols: asc(extractMarkdownSymbols(doc, 'doc.md').map((s) => s.lineStart)),
    sections: asc(findMarkdownHeaders(doc.split('\n')).map((h) => h.index + 1)),
    hints: asc(extractMarkdownHeadings(doc, Infinity).map((h) => h.lineNumber)),
  }
}

describe('YAML front matter is not scanned for headings', () => {
  // Fixture provenance: HAND-DERIVED from the Jekyll front-matter rule (a leading `---` block closed by `---` or `...` is metadata) and the CommonMark setext rule, which would otherwise read the line above the closing `---` as a heading.
  it('reports only the real heading after a closed front-matter block, in all three scanners', () => {
    const doc = ['---', '# yaml comment', 'key: v', '---', '', '# Real'].join('\n')
    expect(allHeadingLines(doc)).toEqual({ symbols: [6], sections: [6], hints: [6] })
  })

  it('does not read lines inside a block closed by `...` fence as a setext heading', () => {
    const doc = ['---', '# c', 'key: v', '...', '', '# Real'].join('\n')
    expect(allHeadingLines(doc)).toEqual({ symbols: [6], sections: [6], hints: [6] })
  })

  it('treats an unclosed leading fence as no front matter', () => {
    const doc = ['---', 'Para', '', '# H'].join('\n')
    expect(allHeadingLines(doc)).toEqual({ symbols: [4], sections: [4], hints: [4] })
  })

  it('only honours a fence on line 1', () => {
    const doc = ['# Top', '---', 'Para', '---', '', '# Later'].join('\n')
    expect(allHeadingLines(doc).symbols).toEqual([1, 3, 6])
  })
})

describe('a rule line under a block that is not a paragraph underlines nothing', () => {
  // Fixture provenance: FORMAT-DERIVED from CommonMark 0.31.2 (https://spec.commonmark.org/0.31.2/) section 4.3 examples 92-94 (a setext underline cannot be a lazy continuation line of a quote or list item), and section 4.6 (an HTML block runs to its end condition, a blank line for start conditions 6 and 7). The doc shapes are the p50 findings, bug 2.
  const none = { symbols: [], sections: [], hints: [] }
  const cases: Array<[string, string[]]> = [
    ['a quote line', ['> Read this first.', '---']],
    ['a quote with a lazy continuation line', ['> foo', 'bar', '---']],
    ['a closing block-level HTML tag', ['</details>', '---']],
    ['an HTML block holding a text line', ['<details>', 'Body', '</details>', '---']],
    ['an opening block-level tag followed by text', ['<div>text', '---']],
    ['a 1) item', ['1) first', '---']],
    ['a wrapped list line', ['- item one', '  wrapped tail', '---']],
    ['a lazy list continuation line', ['- item one', 'wrapped tail', '---']],
    ['a line inside an open div before a rule', ['<div>', 'Title', '---']],
    ['a line inside an open comment before a rule', ['<!--', 'Title', '---']],
    ['a blank line inside an open pre block', ['<pre>', '', 'Title', '---']],
    ['a line after a lone tag line', ['<a name="x">', 'Title', '---']],
    ['a line inside an HTML block that follows a text line', ['Intro', '<table>', 'Title', '---']],
    ['a quote line indented three columns', ['   > quote', '---']],
  ]
  for (const [name, lines] of cases) {
    it(`${name} is plain text in all three scanners`, () => {
      expect(allHeadingLines(lines.join('\n'))).toEqual(none)
    })
  }
})

describe('a real underlined heading is still a heading', () => {
  // Fixture provenance: HAND-DERIVED from the CommonMark 0.31.2 setext rules read at https://spec.commonmark.org/0.31.2/ section 4.3: a paragraph of one or more lines, lazy continuation lines included, underlined; an indented line continues an open paragraph; a paragraph inside a list item is its own block once a blank line separates it.
  const cases: Array<[string, string[], number[]]> = [
    ['one line', ['Title', '====='], [1]],
    ['two lines', ['Line one', 'Line two', '---'], [1]],
    ['a paragraph with an indented continuation line', ['Title', '    more title', '---'], [1]],
    ['a heading after a list and a blank line', ['- item', '', 'Title', '---'], [3]],
    ['a heading in a list item paragraph', ['- item', '', '  Para in item', '  ---'], [3]],
    ['a heading in a nested list item paragraph', ['1. item', '', '    Para in item', '    ---'], [3]],
    ['a heading after a quote and a blank line', ['> quote', '', 'Title', '---'], [3]],
    ['a heading that starts with an inline tag', ['<b>Title</b>', '---'], [1]],
    ['a heading after an HTML block and a blank line', ['<div>x</div>', '', 'Title', '---'], [3]],
    ['a heading after a closed fence', ['- item', '```', 'c', '```', 'Title', '---'], [5]],
    ['a heading after a blank line that ends an HTML block', ['<div>', '', 'Title', '---'], [3]],
    ['a heading after the end marker of a pre block', ['<pre>', 'x', '</pre>', 'Title', '---'], [4]],
    ['a heading whose first line holds text after a tag', ['<a name="x">Title', '---'], [1]],
    ['a heading whose second line is a quote mark indented four columns', ['Title', '    > more', '---'], [1]],
    ['a heading whose second line is a tag indented four columns', ['Title', '    <div>x', '---'], [1]],
    ['a heading whose second line is a number other than one', ['Foo', '2. bar', '---'], [1]],
  ]
  for (const [name, lines, at] of cases) {
    it(`${name} stays a heading in all three scanners`, () => {
      expect(allHeadingLines(lines.join('\n'))).toEqual({ symbols: at, sections: at, hints: at })
    })
  }
})
