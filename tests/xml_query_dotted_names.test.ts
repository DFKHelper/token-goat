import { describe, expect, it } from 'vitest'

import { queryXml } from '../src/xml_query.js'

// Provenance: HAND-DERIVED from the reported symptom: `--xpath '/configuration/system.web'` found nothing because the path was split at its dot. The document is made up.
const CONFIG = '<configuration><system.web><compilation debug="true"/></system.web></configuration>'

describe('xml-query names that contain a dot', () => {
  it('--xpath keeps a dot inside a tag name, so /configuration/system.web is found', () => {
    const res = queryXml(CONFIG, '/configuration/system.web', { xpath: '/configuration/system.web' })
    expect(res.items.map((n) => n.tag)).toEqual(['system.web'])
  })

  it('the dot-path form still splits on dots', () => {
    expect(queryXml('<a><b><c>x</c></b></a>', 'a.b.c').items.map((n) => n.text)).toEqual(['x'])
  })
})
