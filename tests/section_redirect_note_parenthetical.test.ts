import { describe, expect, it } from 'vitest'
import { extractSection } from '../src/section_reader.js'

// Provenance: HAND-DERIVED from the N19-12 report: a query naming one parenthetical or number answered another section silently.
const doc = ['# Doc', '', '## Setup (Windows)', 'win body', '', '## 7. Install', 'seven body', ''].join('\n')

describe('section answered for a different parenthetical or number', () => {
  it('names the query when the parenthetical differs from the heading', () => {
    const r = extractSection(doc, 'Setup (Linux)')
    expect(r?.heading).toBe('Setup (Windows)')
    expect(r?.redirectedFrom).toBe('Setup (Linux)')
  })
  it('names the query when the number differs from the heading', () => {
    const r = extractSection(doc, '5. Install')
    expect(r?.heading).toBe('7. Install')
    expect(r?.redirectedFrom).toBe('5. Install')
  })
  it('stays silent for a plain query that matches a heading with a parenthetical', () => {
    const r = extractSection(doc, 'Setup')
    expect(r?.heading).toBe('Setup (Windows)')
    expect(r?.redirectedFrom).toBeUndefined()
  })
  it('stays silent when the query is the exact heading', () => {
    const r = extractSection(doc, 'Setup (Windows)')
    expect(r?.redirectedFrom).toBeUndefined()
  })
})
