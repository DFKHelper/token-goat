import { describe, expect, it } from 'vitest'

import { formatXmlOutline, outlineXml } from '../src/xml_query.js'

// Provenance: HAND-DERIVED from the reported symptom: outlineXml printed its "more" line once per extra sibling and counted only the elements it displayed. The document is made up.
describe('outlineXml collapsed siblings', () => {
  it('prints one "more" line per tag for the siblings beyond the first three', () => {
    const items = Array.from({ length: 7 }, (_, i) => `<item n="${i}"/>`).join('')
    const summary = outlineXml(`<root>${items}</root>`, { maxDepth: 2 })
    const tags = summary.tree.children.map((c) => c.tag)
    expect(tags).toEqual(['item', 'item', 'item', '... (4 more <item> elements)'])
  })

  it('counts a sibling tag named like an inherited object property, such as constructor, as its own tag', () => {
    const items = Array.from({ length: 7 }, () => '<constructor/>').join('')
    const tags = outlineXml(`<root>${items}</root>`, { maxDepth: 2 }).tree.children.map((c) => c.tag)
    expect(tags).toEqual(['constructor', 'constructor', 'constructor', '... (4 more <constructor> elements)'])
  })

  it('counts a sibling tag named toString the same way', () => {
    const items = Array.from({ length: 7 }, () => '<toString/>').join('')
    const tags = outlineXml(`<root>${items}</root>`, { maxDepth: 2 }).tree.children.map((c) => c.tag)
    expect(tags).toEqual(['toString', 'toString', 'toString', '... (4 more <toString> elements)'])
  })

  it('says that its unique-tag and depth counts cover only the outline it prints', () => {
    const xml = '<root><a><b><c><deep/></c></b></a><x/><x/><x/><x/><x/><x/><x/></root>'
    const summary = outlineXml(xml, { maxDepth: 1 })
    expect(summary.tree.children).toEqual([])
    expect(formatXmlOutline(summary)).toContain('(12 total elements, 1 unique tags in the outline, max depth 1 in the outline)')
  })
})
