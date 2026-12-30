import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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

  it('detects a marker within the first 512 bytes even near the boundary', () => {
    const body = 'x'.repeat(500) + '<html>'
    expect(looksLikeHtml(body)).toBe(true)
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

// Provenance: the python-sqlite3 excerpt is a CAPTURE of docs.python.org (row in tests/fixtures/PROVENANCE.tsv); the inline snippets are HAND-DERIVED from the HTML table, definition-list and heading elements, and the layout table imitates the nested-table pages of the 2000s web.
const sqliteExcerpt = readFileSync(join(import.meta.dirname, 'fixtures', 'web_extract_python_sqlite3_excerpt.html'), 'utf8')

function linesOf(text: string): string[] {
  return text.split('\n').map((line) => line.trim())
}

describe('extractCleanText keeps cells, terms and heading case apart', () => {
  it('prints a real documentation page with one line per table row, bars between cells and the heading case kept', async () => {
    const lines = linesOf(await extractCleanText(sqliteExcerpt))
    expect(lines).toContain('Python type | SQLite type')
    expect(lines).toContain('None | NULL')
    expect(lines).toContain('str | TEXT')
    expect(lines).toContain('bytes | BLOB')
    expect(lines).toContain('SQLite type | Python type')
    expect(lines).toContain('INTEGER | int')
    expect(lines).toContain('SQLite and Python types¶')
    expect(lines).toContain('Cursor objects¶')
    expect(lines.join('\n')).not.toMatch(/SQLITE AND PYTHON|CURSOR OBJECTS/)
  })

  it('puts a defined term and its definition on separate lines in the real page', async () => {
    const lines = linesOf(await extractCleanText(sqliteExcerpt))
    const at = lines.findIndex((line) => line.startsWith('fetchall()'))
    expect(at).toBeGreaterThanOrEqual(0)
    expect(lines[at]).not.toContain('Return all')
    expect(lines.slice(at + 1, at + 4).some((line) => line.startsWith('Return all (remaining) rows'))).toBe(true)
  })

  it('keeps the case of every heading level', async () => {
    const text = await extractCleanText('<body><h1>fetchAll</h1><h2>retriesNumber</h2><h4>camelCase</h4><p>x</p></body>')
    expect(linesOf(text)).toEqual(expect.arrayContaining(['fetchAll', 'retriesNumber', 'camelCase']))
    expect(text).not.toMatch(/FETCHALL|RETRIESNUMBER|CAMELCASE/)
  })

  it('separates the cells of a row with a bar and puts each row on its own line, header cells included', async () => {
    const html = '<body><table><thead><tr><th>Name</th><th>Type</th><th>Default</th></tr></thead><tbody><tr><td>retries</td><td>number</td><td>1</td></tr><tr><td>mode</td><td>string</td><td>x</td></tr></tbody></table></body>'
    const lines = linesOf(await extractCleanText(html))
    expect(lines).toEqual(['Name | Type | Default', 'retries | number | 1', 'mode | string | x'])
  })

  it('escapes a bar inside a cell so the cell stays one cell', async () => {
    const html = '<body><table><tr><td>mode</td><td><code>a | b</code></td><td>x</td></tr></table></body>'
    expect(linesOf(await extractCleanText(html))).toEqual(['mode | a \\| b | x'])
  })

  it('keeps a code block in a cell readable and in order beside its neighbours', async () => {
    const html = '<body><table><tr><td>example</td><td><pre>first line\nsecond line</pre></td><td>after</td></tr></table></body>'
    const text = await extractCleanText(html)
    const lines = linesOf(text)
    expect(lines).toEqual(expect.arrayContaining(['example', 'first line', 'second line', 'after']))
    expect(text.indexOf('example')).toBeLessThan(text.indexOf('first line'))
    expect(text.indexOf('second line')).toBeLessThan(text.indexOf('after'))
    expect(text).not.toMatch(/linesecond|lineafter|exampleFirst/)
  })

  it('puts each term and each definition of a definition list on its own line', async () => {
    const html = '<body><dl><dt>term</dt><dd>definition</dd><dt>second</dt><dd>other</dd></dl></body>'
    const lines = linesOf(await extractCleanText(html)).filter((line) => line !== '')
    expect(lines).toEqual(['term', 'definition', 'second', 'other'])
  })

  it('keeps a page laid out with nested tables readable: every cell stays apart and in order', async () => {
    const html = '<body><table><tr><td><table><tr><td>Nav</td><td>Home</td></tr><tr><td>Nav</td><td>Docs</td></tr></table></td><td><h2>fetchAll</h2><p>The first paragraph of the article.</p><table><tr><td>retries</td><td>number</td></tr></table><p>The closing paragraph.</p></td></tr></table></body>'
    const text = await extractCleanText(html)
    const lines = linesOf(text)
    expect(lines).toEqual(expect.arrayContaining(['Nav | Home', 'Nav | Docs', 'fetchAll', 'The first paragraph of the article.', 'retries | number', 'The closing paragraph.']))
    const order = ['Nav | Home', 'Nav | Docs', 'fetchAll', 'The first paragraph', 'retries | number', 'The closing paragraph'].map((part) => text.indexOf(part))
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(order.every((at) => at >= 0)).toBe(true)
    expect(text).not.toMatch(/HomeNav|DocsFetch|articleretries|numberThe/)
  })
})
