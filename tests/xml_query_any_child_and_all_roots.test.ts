import { describe, expect, it } from 'vitest'

import { queryXml, tryDecodeEmbeddedXml } from '../src/xml_query.js'

// Provenance: HAND-DERIVED. The documents are made up; the expectation follows XPath 1.0 section 3.4 (https://www.w3.org/TR/1999/REC-xpath-19991116/#booleans), where a comparison between a node-set and a string is true when ANY node of the set satisfies it, so a book with two authors matches on either.
const BOOKS = '<lib><book id="1"><author>A</author><author>B</author></book><book id="2"><author>B</author><author>A</author></book><book id="3"><author>C</author></book></lib>'

const ids = (xpath: string): string[] => queryXml(BOOKS, xpath, { xpath }).items.map((n) => n.attributes['id'] ?? '')

describe('a child comparison in a predicate looks at every child of that name', () => {
  it('[author=\'B\'] matches a book whose second or first author is B', () => {
    expect(ids("//book[author='B']")).toEqual(['1', '2'])
  })

  it('[author!=\'B\'] matches a book with any author other than B, and still not one with only B', () => {
    expect(ids("//book[author!='B']")).toEqual(['1', '2', '3'])
    expect(queryXml('<lib><book id="9"><author>B</author><author>B</author></book></lib>', "//book[author!='B']", { xpath: "//book[author!='B']" }).items).toEqual([])
  })
})

// Provenance: HAND-DERIVED. Two escaped sibling elements, as an XML value stored inside another XML file's text.
describe('--decode-embedded-xml prints every top-level element', () => {
  it('prints both escaped <p> blocks', () => {
    const r = tryDecodeEmbeddedXml('&lt;p&gt;first&lt;/p&gt;&lt;p&gt;second&lt;/p&gt;')
    expect(r.decoded).toBe(true)
    expect(r.text).toContain('first')
    expect(r.text).toContain('second')
  })

  it('still prints a single root once', () => {
    const r = tryDecodeEmbeddedXml('&lt;p&gt;only&lt;/p&gt;')
    expect(r.text.match(/only/g)?.length).toBe(1)
  })
})
