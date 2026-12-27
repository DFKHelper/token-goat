import { describe, expect, it } from 'vitest'
import { outlineHtml, parseHtml, stripMarkupForText } from '../src/html_query.js'

// HAND-DERIVED: the inputs are small pages written from the HTML syntax rules (a quoted attribute value may hold `>`; a heading may wrap its text in a link; a Svelte page uses `svelte:head`).
describe('stripMarkupForText ends a tag outside its quotes', () => {
  it('keeps the text after a tag whose quoted attribute holds a greater-than sign', () => {
    expect(stripMarkupForText('<div class="[&>p]:mt-4">Hello</div>').replace(/\s+/g, ' ').trim()).toBe('Hello')
  })

  it('keeps the text after a single-quoted attribute that holds a greater-than sign', () => {
    expect(stripMarkupForText("<a title='a>b'>Go</a>").replace(/\s+/g, ' ').trim()).toBe('Go')
  })

  it('does not swallow the rest of the page when a quote is never closed', () => {
    const out = stripMarkupForText('<p>one</p><div class="oops>two</div><p>three</p>')
    expect(out).toContain('one')
    expect(out).toContain('three')
  })
})

describe('outlineHtml heading text', () => {
  it('titles a heading whose text sits in a nested element', () => {
    const summary = outlineHtml('<h2><a href="#x">Install</a></h2>')
    expect(summary.headings.map((h) => h.text)).toEqual(['Install'])
  })

  it('still titles a heading with plain text', () => {
    expect(outlineHtml('<h1>Plain</h1>').headings.map((h) => h.text)).toEqual(['Plain'])
  })
})

describe('parseHtml tag names with a colon', () => {
  it('accepts a namespaced opening and closing tag without a malformed-tag issue', () => {
    const { issues, root } = parseHtml('<svelte:head><title>x</title></svelte:head>')
    expect(issues.filter((i) => i.type === 'error')).toEqual([])
    expect(root.children[0]?.tag).toBe('svelte:head')
  })
})

// HAND-DERIVED: tag names are lower-cased, and a tag name starts with a letter, so only constructor of the names that are properties of every plain object can reach the tables.
describe('parseHtml tag names that are properties of every object', () => {
  it.each(['constructor'])('counts a <%s> inside a <p> as one open and one close of that tag, without a TypeError', (name) => {
    const { root, tagCounts } = parseHtml(`<p><${name}></${name}>text</p>`)
    expect(root.children[0]?.tag).toBe('p')
    expect(Object.entries(tagCounts).find(([tag]) => tag === name)?.[1]).toEqual({ open: 1, close: 1, diff: 0 })
  })
})
