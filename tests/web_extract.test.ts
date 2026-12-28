import { describe, expect, it } from 'vitest'

import { extractCleanText, looksLikeHtml } from '../src/web_extract.js'

describe('looksLikeHtml', () => {
  it('detects a doctype declaration', () => {
    expect(looksLikeHtml('<!DOCTYPE html><html><body>hi</body></html>')).toBe(true)
  })

  it('detects an <html> tag without a doctype', () => {
    expect(looksLikeHtml('<html><body>hi</body></html>')).toBe(true)
  })

  it('detects a bare <body> fragment with no <html>/<!doctype> wrapper', () => {
    expect(looksLikeHtml('<body class="x">hi</body>')).toBe(true)
  })

  it('is case-insensitive', () => {
    expect(looksLikeHtml('<!DOCTYPE HTML><HTML><BODY>hi</BODY></HTML>')).toBe(true)
  })

  it('returns false for plain text', () => {
    expect(looksLikeHtml('just some plain text response')).toBe(false)
  })

  it('returns false for JSON', () => {
    expect(looksLikeHtml('{"key": "value", "nested": {"a": 1}}')).toBe(false)
  })

  it('returns false for a bare word containing "html" that is not a real tag (mutation-testing gap: the regex requires a tag boundary, not just the substring "html")', () => {
    expect(looksLikeHtml('this document discusses html and css')).toBe(false)
  })

  it('only sniffs the first 512 bytes and misses a marker further in (mutation-testing gap: the sniff window is load-bearing, not the whole body)', () => {
    const body = 'x'.repeat(600) + '<html><body>hi</body></html>'
    expect(looksLikeHtml(body)).toBe(false)
  })

  // The sniff used to find the marker anywhere in the first 512 characters, so this row pinned `'x'.repeat(500) + '<html>'` as HTML; a page now has to begin with the marker, after only white space, a byte order mark, comments or an XML declaration.
  it('does not take text for a page because a tag sits near the start of it', () => {
    expect(looksLikeHtml('x'.repeat(500) + '<html>')).toBe(false)
  })

  // Provenance: HAND-DERIVED. The first two are what `curl -s` returns for a layout source file and a README that mention the tags; the rest are the prefixes a real page may carry before its doctype (HTML Living Standard, "the DOCTYPE" and "comments" sections; XML 1.0 section 2.8 for the declaration).
  it.each([
    ['a source file that holds an html tag', 'export default function Layout({ children }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  )\n}\n'],
    ['markdown that names the body tag', '# Notes\n\nPut the script just before the closing `<body>` tag, and set `<html lang>` on the root.\n'],
    ['a comment that mentions a tag', '# config\n# the template wraps everything in <html> and <body>\nkey = 1\n'],
  ])('returns false for %s', (_label, body) => {
    expect(looksLikeHtml(body)).toBe(false)
  })

  it.each([
    ['white space', '\n  \t<!DOCTYPE html><html><body>hi</body></html>'],
    ['a byte order mark', '\uFEFF<!DOCTYPE html><html><body>hi</body></html>'],
    ['a byte order mark and white space', '\uFEFF\r\n<html lang="en"><body>hi</body></html>'],
    ['a comment', '<!-- saved from url=(0022)https://example.com -->\n<!DOCTYPE html><html><body>hi</body></html>'],
    ['two comments', '<!-- a --><!-- b -->\n<html><body>hi</body></html>'],
    ['a comment longer than the old window', `<!--${' licence text'.repeat(80)}-->\n<!DOCTYPE html><html><body>hi</body></html>`],
    ['an XML declaration', '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>hi</body></html>'],
    ['an XML declaration and a comment', '<?xml version="1.0"?>\n<!-- c -->\n<html><body>hi</body></html>'],
  ])('still detects a page that starts with %s', (_label, body) => {
    expect(looksLikeHtml(body)).toBe(true)
  })

  it('returns false for an unterminated comment, and quickly for a long run of them', () => {
    expect(looksLikeHtml('<!-- never closed <html><body>'.repeat(50))).toBe(false)
    expect(looksLikeHtml('<!--'.repeat(5000) + '<html>')).toBe(false)
  })
})

describe('extractCleanText', () => {
  it('strips script and style content entirely', async () => {
    const html = '<html><head><style>body{color:red}</style><script>evil()</script></head><body><p>Real text</p></body></html>'
    const result = await extractCleanText(html)
    expect(result).toContain('Real text')
    expect(result).not.toContain('evil()')
    expect(result).not.toContain('color:red')
  })

  it('drops images entirely instead of rendering alt text as a placeholder', async () => {
    const html = '<body><p>Before</p><img src="x.png" alt="a photo"><p>After</p></body>'
    const result = await extractCleanText(html)
    expect(result).toContain('Before')
    expect(result).toContain('After')
    expect(result).not.toContain('a photo')
  })

  it('keeps link text but drops the href URL', async () => {
    const html = '<body><a href="https://example.com/very-long-tracking-url">Click here</a></body>'
    const result = await extractCleanText(html)
    expect(result).toContain('Click here')
    expect(result).not.toContain('https://example.com')
  })

  it('trims leading and trailing whitespace from the result', async () => {
    const html = '<body>   <p>content</p>   </body>'
    const result = await extractCleanText(html)
    expect(result).toBe(result.trim())
    expect(result).toBe('content')
  })
})
