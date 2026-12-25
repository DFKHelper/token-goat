import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import {
  parseXml,
  outlineXml,
  formatXmlOutline,
  queryXml,
  serializeXmlNode,
  xmlNodeToJson,
} from '../src/xml_query.js'
import { parseXmlPath } from '../src/xml_selector.js'
import { runXmlOutline, runXmlQuery } from '../src/read_structured_data.js'
import { captureStdout } from './helpers/capture-stdout.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

function captureStderr(fn: () => void): string {
  let captured = ''
  const origWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    if (typeof chunk === 'string') captured += chunk
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stderr.write
  try {
    fn()
  } finally {
    process.stderr.write = origWrite
  }
  return captured
}

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<catalog name="Main Catalog" version="1.0">
  <description>Sample book catalog</description>
  <book id="bk101" genre="Computer">
    <author>Gambardella, Matthew</author>
    <title>XML Developer's Guide</title>
    <price>44.95</price>
  </book>
  <book id="bk102" genre="Fantasy">
    <author>Ralls, Kim</author>
    <title>Midnight Rain</title>
    <price>5.95</price>
  </book>
  <book id="bk103" genre="Fantasy">
    <author>Corets, Eva</author>
    <title>Maeve Ascendant</title>
    <price>7.95</price>
  </book>
</catalog>`

describe('parseXml', () => {
  it('parses well-formed XML with attributes, children, and text', () => {
    const root = parseXml(SAMPLE_XML)
    expect(root.tag).toBe('catalog')
    expect(root.attributes['name']).toBe('Main Catalog')
    expect(root.attributes['version']).toBe('1.0')
    expect(root.children.length).toBe(4)
    expect(root.children[0]?.tag).toBe('description')
    expect(root.children[0]?.text).toBe('Sample book catalog')
    expect(root.children[1]?.tag).toBe('book')
    expect(root.children[1]?.attributes['id']).toBe('bk101')
  })

  it('handles self-closing tags and CDATA', () => {
    const xml = '<root><item id="1"/><data><![CDATA[Some <raw> data & stuff]]></data></root>'
    const root = parseXml(xml)
    expect(root.tag).toBe('root')
    expect(root.children[0]?.tag).toBe('item')
    expect(root.children[0]?.attributes['id']).toBe('1')
    expect(root.children[1]?.tag).toBe('data')
    expect(root.children[1]?.text).toBe('Some <raw> data & stuff')
  })

  it('handles XML entities &amp; &lt; &gt; &quot; &apos; and numeric entities', () => {
    const xml = '<msg title="Tom &amp; Jerry &quot;Show&quot;">A &lt; B &gt; C &#65; &#x42;</msg>'
    const root = parseXml(xml)
    expect(root.attributes['title']).toBe('Tom & Jerry "Show"')
    expect(root.text).toBe('A < B > C A B')
  })

  it('throws on empty or whitespace-only input', () => {
    expect(() => parseXml('')).toThrow(/No valid XML root element found/)
    expect(() => parseXml('   \n\t  ')).toThrow(/No valid XML root element found/)
  })
})

describe('outlineXml and formatXmlOutline', () => {
  it('summarizes XML structure with tag name, count, attributes, and depth', () => {
    const summary = outlineXml(SAMPLE_XML)
    expect(summary.rootTag).toBe('catalog')
    expect(summary.totalElements).toBe(14)
    expect(summary.tree.tag).toBe('catalog')
    expect(summary.tree.attributes).toEqual({ name: 'Main Catalog', version: '1.0' })
    expect(summary.tree.children.map((c) => c.tag)).toEqual([
      'description',
      'book',
      'book',
      'book',
    ])
    const bookOutline = summary.tree.children.find((c) => c.tag === 'book')
    expect(bookOutline?.attributes).toEqual({ id: 'bk101', genre: 'Computer' })
    expect(bookOutline?.children.map((c) => c.tag)).toEqual(['author', 'title', 'price'])
  })

  it('formats text outline cleanly', () => {
    const summary = outlineXml(SAMPLE_XML)
    const formatted = formatXmlOutline(summary)
    expect(formatted).toContain('<catalog> [name="Main Catalog" version="1.0"]')
    expect(formatted).toContain('  <description> (~19 chars text)')
    expect(formatted).toContain('  <book> [id="bk101" genre="Computer"]')
    expect(formatted).toContain('    <author> (~20 chars text)')
    expect(formatted).toContain('    <title> (~21 chars text)')
    expect(formatted).toContain('    <price> (~5 chars text)')
  })

  it('respects maxDepth option', () => {
    const summary = outlineXml(SAMPLE_XML, { maxDepth: 1 })
    expect(summary.tree.children.length).toBe(0)
  })
})

describe('parseXmlPath', () => {
  it('parses slash-separated and dot-separated paths', () => {
    expect(parseXmlPath('catalog/book/title')).toEqual([
      { tag: 'catalog', isRecursive: false },
      { tag: 'book', isRecursive: false },
      { tag: 'title', isRecursive: false },
    ])
    expect(parseXmlPath('catalog.book.title')).toEqual([
      { tag: 'catalog', isRecursive: false },
      { tag: 'book', isRecursive: false },
      { tag: 'title', isRecursive: false },
    ])
  })

  it('parses wildcard [*] and index [0]', () => {
    expect(parseXmlPath('catalog/book[*]/title')).toEqual([
      { tag: 'catalog', isRecursive: false },
      { tag: 'book', isRecursive: false, allIndices: true },
      { tag: 'title', isRecursive: false },
    ])
    expect(parseXmlPath('catalog/book[1]/title')).toEqual([
      { tag: 'catalog', isRecursive: false },
      { tag: 'book', isRecursive: false, index: 1 },
      { tag: 'title', isRecursive: false },
    ])
  })

  it('parses attribute selectors @attr and attribute filter [@attr=val]', () => {
    expect(parseXmlPath('catalog/book[@genre=Fantasy]/@id')).toEqual([
      { tag: 'catalog', isRecursive: false },
      { tag: 'book', isRecursive: false, attributeFilter: { name: 'genre', value: 'Fantasy' } },
      { tag: '', isRecursive: false, attributeSelect: 'id' },
    ])
  })

  // FORMAT-DERIVED: predicate stacking is XPath 1.0 §2.4, "a predicate filters a node-set with respect to an axis to produce a new node-set", applied left to right. Read off the spec, not off xml_query.ts's own regexes.
  it('keeps every bracket clause on a segment, not just the last one', () => {
    // Pre-fix, the three clause regexes were anchored at the end of the whole segment, so the index regex matched the trailing `[2]`, the if/else chain short-circuited before the attribute regex ran, and a greedy `\[.*\]$` strip took `@id='1'` off the tag. The parse came back as a bare positional step and the command answered from it without a word. Asserted on `predicates`, which carries every clause in source order. The singular `attributeFilter` beside it is a legacy field holding only the last attribute clause, so reading stacking off it would report `lang` alone and agree with the very bug this covers.
    expect(parseXmlPath("item[@id='1'][2]")[0]?.predicates).toEqual([
      { kind: 'attrEquals', name: 'id', value: '1' },
      { kind: 'index', index: 2 },
    ])
    expect(parseXmlPath("item[@id='1'][@lang='en']")[0]?.predicates).toEqual([
      { kind: 'attrEquals', name: 'id', value: '1' },
      { kind: 'attrEquals', name: 'lang', value: 'en' },
    ])
  })
})

describe('queryXml', () => {
  it('extracts single element or root on non-fanned path', () => {
    const res = queryXml(SAMPLE_XML, 'catalog/book[0]/title')
    expect(res.fanned).toBe(false)
    expect(res.items.length).toBe(1)
    expect(res.items[0]?.text).toBe("XML Developer's Guide")
  })

  it('indexes into the filtered set, not the raw siblings, when a segment carries both clauses', () => {
    // Pre-fix this returned book[0], "XML Developer's Guide" -- genre Computer, the one book the filter excludes -- as a single confident answer with no warning.
    const res = queryXml(SAMPLE_XML, "catalog/book[@genre='Fantasy'][0]")
    expect(res.items.length).toBe(1)
    expect(res.items[0]?.children.find((c) => c.tag === 'title')?.text).toBe('Midnight Rain')
    // The second filter has to hold too: bk101 is a Computer book, so nothing matches both.
    expect(queryXml(SAMPLE_XML, "catalog/book[@genre='Fantasy'][@id='bk101']").items).toEqual([])
    // A typo'd predicate must not read as no predicate. Scanning clauses left to right made it easy to drop an unclosed one silently and answer a filtered query with the whole element list.
    expect(queryXml(SAMPLE_XML, "catalog/book[@genre='Fantasy'").items).toEqual([])
    expect(
      queryXml(SAMPLE_XML, "catalog/book[@genre='Fantasy'][@id='bk103']").items[0]?.children.find((c) => c.tag === 'title')?.text,
    ).toBe('Maeve Ascendant')
  })

  it('matches nothing, not everything, when a predicate is beyond this parser', () => {
    // HAND-DERIVED: the two books are chosen so the unfiltered list and the correctly filtered one differ in size, which is what separates "dropped the predicate" from "applied it".
    const xml = `<catalog><book archived="true"/><book/></catalog>`
    // `not()` is well-formed XPath this parser has no case for, so it parses to null. Pre-fix the null was skipped and the step ran unfiltered, answering a filtering query with both books.
    expect(queryXml(xml, '//book[not(@archived)]').items).toEqual([])
    expect(queryXml(xml, '//book').items.length).toBe(2)
    // An empty clause is the same kind of typo and gets the same answer, rather than reading as no clause at all.
    expect(queryXml(xml, '//book[]').items).toEqual([])
  })

  it('refuses a whole boolean expression when one of its arms is beyond this parser', () => {
    // HAND-DERIVED: the first book satisfies the readable arm of both expressions, so filtering the unreadable arm out rather than propagating it would return it.
    const xml = `<catalog><book a="1" archived="true"/><book a="0"/></catalog>`
    // Dropping the null arm would evaluate the conjunction as `@a='1'` alone, widening the match to the very row `not(@archived)` was written to exclude.
    expect(queryXml(xml, `//book[@a='1' and not(@archived)]`).items).toEqual([])
    // The disjunction cannot be answered either: an arm that cannot be evaluated could be the one that decides it.
    expect(queryXml(xml, `//book[not(@archived) or @a='1']`).items).toEqual([])
  })

  it('reads a value whose delimiter is one quote character and whose content is the other', () => {
    // HAND-DERIVED: an attribute value containing a literal double quote, delimited by single quotes, which XML permits.
    const xml = `<catalog><book name='A"B'/><book name='other'/></catalog>`
    // Pre-fix the literal pattern was `["']([^"']*)["']`, which rejects both quote characters in the content rather than only the delimiter, so the clause failed to parse and matched nothing.
    const res = queryXml(xml, `//book[@name='A"B']`)
    expect(res.items.length).toBe(1)
    expect(res.items[0]?.attributes.name).toBe('A"B')
    expect(queryXml(xml, `//book[contains(@name,'A"B')]`).items.length).toBe(1)
    expect(queryXml(xml, `//book[starts-with(@name,'A"')]`).items.length).toBe(1)
    // Text content carries its own literal pattern, which was fixed separately and so needs its own case.
    const textXml = `<catalog><book>A"B</book><book>z</book></catalog>`
    expect(queryXml(textXml, `//book[contains(text(),'A"B')]`).items.length).toBe(1)
  })

  it('binds or looser than and, as XPath 1.0 requires', () => {
    // HAND-DERIVED: book 1 satisfies only the `or` arm, book 2 satisfies only the `and` arm, book 3 satisfies neither -- so `A or (B and C)` gives 2 and the wrong grouping `(A or B) and C` gives 1.
    const xml = `<catalog><book a="1" c="0"/><book b="2" c="3"/><book b="2" c="0"/></catalog>`
    const res = queryXml(xml, `//book[@a='1' or @b='2' and @c='3']`)
    expect(res.items.length).toBe(2)
    expect(res.items.map((n) => n.attributes.c)).toEqual(['0', '3'])
  })

  it('extracts multiple elements with wildcard or multi-match tags', () => {
    const res = queryXml(SAMPLE_XML, 'catalog/book[*]/title')
    expect(res.fanned).toBe(true)
    expect(res.items.length).toBe(3)
    expect(res.items.map((n) => n.text)).toEqual([
      "XML Developer's Guide",
      'Midnight Rain',
      'Maeve Ascendant',
    ])
  })

  it('filters elements by attribute [@genre=Fantasy]', () => {
    const res = queryXml(SAMPLE_XML, 'catalog/book[@genre=Fantasy]/title')
    expect(res.fanned).toBe(true)
    expect(res.items.length).toBe(2)
    expect(res.items.map((n) => n.text)).toEqual(['Midnight Rain', 'Maeve Ascendant'])
  })

  it('filters elements by child element [genre=Fantasy] or [price=3]', () => {
    const xml = `<items>
      <item><id>1</id><price>10</price></item>
      <item><id>2</id><price>3</price></item>
      <item><id>3</id><price>25</price></item>
    </items>`
    const res = queryXml(xml, 'items/item[price=3]/id')
    expect(res.fanned).toBe(true)
    expect(res.items.map((n) => n.text)).toEqual(['2'])
  })

  it('extracts attribute values with trailing @attr', () => {
    const res = queryXml(SAMPLE_XML, 'catalog/book[*]/@id')
    expect(res.fanned).toBe(true)
    expect(res.attributeValues).toEqual(['bk101', 'bk102', 'bk103'])
  })

  it('extracts single attribute value on non-fanned path', () => {
    const res = queryXml(SAMPLE_XML, 'catalog/@name')
    expect(res.fanned).toBe(false)
    expect(res.attributeValues).toEqual(['Main Catalog'])
  })

  it('converts XML node to JSON faithfully', () => {
    const root = parseXml('<user id="10"><name>Alice</name><role>Admin</role></user>')
    const json = xmlNodeToJson(root)
    expect(json).toEqual({
      '@id': '10',
      name: 'Alice',
      role: 'Admin',
    })
  })

  it('serializes XML node to clean XML string', () => {
    const root = parseXml('<book id="1"><title>Hello &amp; World</title></book>')
    const text = serializeXmlNode(root)
    expect(text).toContain('<book id="1">')
    expect(text).toContain('  <title>Hello &amp; World</title>')
    expect(text).toContain('</book>')
  })
})

describe('runXmlOutline and runXmlQuery CLI commands', () => {
  let tmpDir: string
  let xmlFile: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xml-test-'))
    xmlFile = path.join(tmpDir, 'test.xml')
    fs.writeFileSync(xmlFile, SAMPLE_XML, 'utf8')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('runXmlOutline prints outline in text mode', () => {
    const stdout = captureStdout(() => {
      const code = runXmlOutline({ file: xmlFile })
      expect(code).toBe(0)
    })
    expect(stdout).toContain('<catalog> [name="Main Catalog" version="1.0"]')
    expect(stdout).toContain('<book> [id="bk101" genre="Computer"]')
  })

  it('runXmlOutline prints JSON when --json passed', () => {
    const stdout = captureStdout(() => {
      const code = runXmlOutline({ file: xmlFile, json: true })
      expect(code).toBe(0)
    })
    const parsed = JSON.parse(stdout)
    expect(parsed.rootTag).toBe('catalog')
    expect(parsed.totalElements).toBe(14)
  })

  it('runXmlQuery extracts matching XML elements in text and JSON modes', () => {
    const stdoutText = captureStdout(() => {
      const code = runXmlQuery({ file: xmlFile, path: 'catalog/book[@id=bk101]' })
      expect(code).toBe(0)
    })
    expect(stdoutText).toContain('<book id="bk101" genre="Computer">')
    expect(stdoutText).toContain('<title>XML Developer\'s Guide</title>')

    const stdoutJson = captureStdout(() => {
      const code = runXmlQuery({ file: xmlFile, path: 'catalog/book[*]/@id', json: true })
      expect(code).toBe(0)
    })
    const parsed = JSON.parse(stdoutJson)
    expect(parsed.items).toEqual(['bk101', 'bk102', 'bk103'])
  })

  it('runXmlQuery handles missing file or invalid XML gracefully', () => {
    const stderrMissing = captureStderr(() => {
      const code = runXmlQuery({ file: path.join(tmpDir, 'nonexistent.xml'), path: 'root' })
      expect(code).toBe(1)
    })
    expect(stderrMissing).toContain('Could not read')

    const badXmlFile = path.join(tmpDir, 'bad.xml')
    fs.writeFileSync(badXmlFile, '   ', 'utf8')
    const stderrBad = captureStderr(() => {
      const code = runXmlOutline({ file: badXmlFile })
      expect(code).toBe(1)
    })
    expect(stderrBad).toContain('Failed to parse XML')
  })
})

// Both the candidate list and the attribute-value list were appended with `push(...array)`, a call with one argument per item, which fails with "Maximum call stack size exceeded" above roughly 125,000 items. A 300,000-element document reached it, and `xml-query` is the command that exists so a document that size never has to be read whole.
describe('a document with more elements than can be spread as call arguments', () => {
  const HUGE = 200_000

  it('matches every element instead of overflowing the call stack', () => {
    const xml = `<root>${'<item id="1"/>'.repeat(HUGE)}</root>`

    expect(queryXml(xml, '/root/item').items).toHaveLength(HUGE)
  })
})

// HAND-DERIVED: a two-book document where the height predicates separate the books, so a predicate that was silently dropped answers with both.
describe('an --xpath expression the engine cannot read', () => {
  const xml = `<catalog><book height="50"/><book height="30"/></catalog>`
  const xpathItems = (expr: string): number => queryXml(xml, expr, { xpath: expr }).items.length

  it('is refused as unsupported, not answered with an empty or unfiltered result', () => {
    expect(() => queryXml(xml, '//book[@height>40]', { xpath: '//book[@height>40]' })).toThrow(/unsupported/)
    expect(() => queryXml(xml, '//book[position()=2]', { xpath: '//book[position()=2]' })).toThrow(/unsupported/)
    expect(() => queryXml(xml, 'count(//book)', { xpath: 'count(//book)' })).toThrow(/unsupported/)
  })

  it('keeps the result of every predicate form the engine reads', () => {
    expect(xpathItems('//book[1]')).toBe(1)
    expect(xpathItems('//book[last()]')).toBe(1)
    expect(xpathItems('//book[*]')).toBe(2)
    expect(xpathItems('//book[@height]')).toBe(2)
    expect(xpathItems("//book[@height='30']")).toBe(1)
    expect(xpathItems("//book[contains(@height,'3')]")).toBe(1)
    expect(xpathItems("//book[starts-with(@height,'3')]")).toBe(1)
    expect(xpathItems("//book[@height='30' or @height='50']")).toBe(2)
    expect(queryXml(xml, '//book/@height', { xpath: '//book/@height' }).attributeValues).toEqual(['50', '30'])
  })

  it('exits 1 from the CLI with the unsupported message', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xpath-refuse-'))
    const file = path.join(dir, 'unsupported-xpath.xml')
    fs.writeFileSync(file, xml, 'utf8')
    const stderr = captureStderr(() => {
      expect(runXmlQuery({ file, xpath: '//book[@height>40]' })).toBe(1)
    })
    expect(stderr).toContain('unsupported')
  })
})
