/** A paragraph inside a list item is underlined into a heading only by a line indented to the item's content column (CommonMark 0.31.2 4.3 and 5.2); `---` at the left margin below it is a rule, so no scanner may read the paragraph as a heading. Provenance: HAND-DERIVED from the CommonMark 0.31.2 text (4.3 setext headings, 5.2 list items); the three scanners are the production ones. */
import { describe, expect, it } from 'vitest'

import { extractMarkdownHeadings } from '../src/hints/markdown_hints.js'
import { extractMarkdownSymbols } from '../src/parser_structured.js'
import { findMarkdownHeaders } from '../src/section_reader.js'

/** The 1-based first lines of the headings each of the three scanners finds in `text`, in one list per scanner. */
function headingLines(text: string): { hints: number[]; symbols: number[]; sections: number[] } {
  return {
    hints: extractMarkdownHeadings(text, Infinity).map((h) => h.lineNumber),
    symbols: extractMarkdownSymbols(text, 'doc.md').filter((s) => s.kind === 'heading').map((s) => s.lineStart),
    sections: findMarkdownHeaders(text.split(/\r?\n/)).map((h) => h.index + 1),
  }
}

const NONE = { hints: [], symbols: [], sections: [] }

describe('a rule at the left margin below a paragraph inside a list item', () => {
  it('is a rule after a bullet item paragraph', () => {
    expect(headingLines('- item\n\n  Para\n---\n')).toEqual(NONE)
  })

  it('is a rule after a numbered item paragraph indented three spaces', () => {
    expect(headingLines('1. item\n\n   Para\n---\n')).toEqual(NONE)
  })

  it('is a rule when the lines end in CRLF', () => {
    expect(headingLines('- item\r\n\r\n  Para\r\n---\r\n')).toEqual(NONE)
  })

  it('is a rule when the underline is made of equals signs', () => {
    expect(headingLines('- item\n\n  Para\n===\n')).toEqual(NONE)
  })
})

describe('an underline that stays a heading', () => {
  it('reads a paragraph and an underline indented by two spaces as a heading', () => {
    expect(headingLines('  Para\n  ---\n')).toEqual({ hints: [1], symbols: [1], sections: [1] })
  })

  it('reads a list item paragraph underlined at the content column as a heading', () => {
    expect(headingLines('- item\n\n  Para\n  ---\n')).toEqual({ hints: [3], symbols: [3], sections: [3] })
  })

  it('reads a paragraph at the margin after an earlier list as a heading', () => {
    expect(headingLines('- item\n\nPara\n---\n')).toEqual({ hints: [3], symbols: [3], sections: [3] })
  })
})
