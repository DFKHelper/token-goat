/** An XML doctype that never closes must not cost the square of the document. The old doctype pattern read to the end of the text from every `<!DOCTYPE` opener, so 60000 openers took about a minute where the linear walk takes milliseconds; the test sets a size the old form could not finish inside the test's own timeout and asserts what the walk returns, with no clock reading. Provenance: HAND-DERIVED. The shape `<!DOCTYPE "` repeated, then `'>`, hides the only `>` inside an unclosed quote for every opener (measured on the old pattern: 62 ms at 2000 openers, 231 ms at 4000). */
import { describe, expect, it } from 'vitest'

import { parseXmlTree, xmlTokens, xmlTokenSource } from '../src/xml_query.js'

describe('xmlTokens on doctypes that never close', () => {
  it('finishes 60000 unclosed openers and finds no token', () => {
    const text = '<!DOCTYPE "'.repeat(60000) + "'>"
    expect([...xmlTokens(text)]).toEqual([])
    expect(parseXmlTree(text + '<r/>')).toBeDefined()
  })

  it('still finds a doctype that closes after unclosed ones, as the pattern does', () => {
    const text = '<!DOCTYPE "<!DOCTYPE a>"><r/>'
    const walk = [...xmlTokens(text)].map((t) => [t.match.index, t.end, t.match[0]])
    const re = new RegExp(xmlTokenSource(), 'gi')
    const pattern: Array<[number, number, string]> = []
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) pattern.push([m.index, re.lastIndex, m[0]])
    expect(walk).toEqual(pattern)
    expect(walk[0]![2]).toBe('<!DOCTYPE "<!DOCTYPE a>">')
  })
})
