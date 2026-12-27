import { describe, expect, it } from 'vitest'

import { parseXmlTree } from '../src/xml_query.js'

// Provenance: HAND-DERIVED from the report that found it: a doctype opener, forty `[x]` groups and an unclosed quote. The old pattern tried every way of splitting the groups between its alternatives and so took time exponential in their count; a hand scan reads each character once, so the input below returns at once and its result is the same however many groups it holds.
describe('parseXmlTree reads a hostile document type declaration in one pass', () => {
  it.each([40, 20000])('finishes on a doctype with %i bracket groups and an unclosed quote', (groups) => {
    const tree = parseXmlTree(`<!DOCTYPE a ${'[x]'.repeat(groups)}"<r/>`)
    expect(tree.doctype).toBeNull()
    expect(tree.root?.tag).toBe('r')
  })

  it('still reads a well-formed doctype with an internal subset and quoted literals', () => {
    const tree = parseXmlTree('<!DOCTYPE note SYSTEM "a>b.dtd" [<!ENTITY e "v">]><note/>')
    expect(tree.doctype).toBe('note SYSTEM "a>b.dtd" [<!ENTITY e "v">]')
    expect(tree.root?.tag).toBe('note')
  })
})
