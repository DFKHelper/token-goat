// Provenance: HAND-DERIVED from the XPath 1.0 recommendation (W3C, https://www.w3.org/TR/1999/REC-xpath-19991116/: section 2.4 predicates apply in order, section 3.4 a comparison with an empty node-set is false, section 2.2 `..` and `child::` are axis steps) and from the dotted-path syntax documented in the xml-query help; the documents are made up for these rows and the strings are data that no shell runs.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runXmlQuery } from '../src/read_structured_data.js'
import { queryXml, type XmlNode } from '../src/xml_query.js'
import { captureStdout } from './helpers/capture-stdout.js'

const ATTRS = '<items><item id="1" status="active"/><item id="2" status="active"/><item id="3" status="done"/></items>'
const CHILDREN = '<items><item><id>1</id><status>active</status></item><item><id>2</id><status>active</status></item><item><id>3</id><status>done</status></item></items>'
const BOTH = '<items><item id="1" status="x"><status>active</status></item><item id="2" status="active"/><item id="3"><status>done</status></item></items>'
const FLAGS = '<items><item id="1" flag="y"/><item id="2"/><item id="3" flag="x"/></items>'

function idOf(node: XmlNode): string {
  return node.attributes['id'] ?? node.children.find((child) => child.tag === 'id')?.text.trim() ?? '?'
}

function ids(xml: string, expression: string, xpath = false): string[] {
  return queryXml(xml, expression, xpath ? { xpath: expression } : {}).items.map(idOf)
}

function captureStderr(fn: () => void): string {
  let captured = ''
  const origWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    if (typeof chunk === 'string') captured += chunk
    return true
  }) as typeof process.stderr.write
  try {
    fn()
  } finally {
    process.stderr.write = origWrite
  }
  return captured
}

describe('one predicate, several predicates and a predicate with an index are judged by one rule', () => {
  it.each([ATTRS, CHILDREN])('finds the same items with one predicate, with an index behind it and joined by and (%#)', (xml) => {
    expect(ids(xml, 'items/item[status=active]')).toEqual(['1', '2'])
    expect(ids(xml, 'items/item[status=active][0]')).toEqual(['1'])
    expect(ids(xml, 'items/item[status=active][1]')).toEqual(['2'])
    expect(ids(xml, 'items/item[status=active][-1]')).toEqual(['2'])
    expect(ids(xml, 'items/item[status=active][id=2]')).toEqual(['2'])
    expect(ids(xml, 'items/item[status=active and id=2]')).toEqual(['2'])
    expect(ids(xml, 'items/item[status=active or id=3]')).toEqual(['1', '2', '3'])
  })

  it('reads a name without @ as the attribute or a child element of that name, in the dot path', () => {
    expect(ids(BOTH, 'items/item[status=active]')).toEqual(['1', '2'])
    expect(ids(BOTH, 'items/item[status=active][1]')).toEqual(['2'])
    expect(ids(BOTH, 'items/item[status=active and id=2]')).toEqual(['2'])
  })

  it('reads @name as the attribute only, in the dot path', () => {
    expect(ids(BOTH, 'items/item[@status=active]')).toEqual(['2'])
    expect(ids(BOTH, 'items/item[@status=active][0]')).toEqual(['2'])
  })

  it('reads a name without @ as the child element only, in --xpath', () => {
    expect(ids(ATTRS, "//item[status='active']", true)).toEqual([])
    expect(ids(CHILDREN, "//item[status='active']", true)).toEqual(['1', '2'])
    expect(ids(CHILDREN, "//item[status='active'][2]", true)).toEqual(['2'])
    expect(ids(CHILDREN, "//item[status='active' and id='2']", true)).toEqual(['2'])
    expect(ids(BOTH, "//item[status='active']", true)).toEqual(['1'])
  })

  it('reads @name as the attribute only, in --xpath, one predicate or several', () => {
    expect(ids(ATTRS, "//item[@status='active']", true)).toEqual(['1', '2'])
    expect(ids(ATTRS, "//item[@status='active'][2]", true)).toEqual(['2'])
    expect(ids(ATTRS, "//item[@status='active' and @id='2']", true)).toEqual(['2'])
    expect(ids(BOTH, "//item[@status='active']", true)).toEqual(['2'])
  })

  it('keeps the dot path lenient for a not-equal test on a missing attribute and makes --xpath false', () => {
    expect(ids(FLAGS, 'items/item[@flag!=x]')).toEqual(['1', '2'])
    expect(ids(FLAGS, 'items/item[@flag!=x][0]')).toEqual(['1'])
    expect(ids(FLAGS, "//item[@flag!='x']", true)).toEqual(['1'])
    expect(ids(FLAGS, "//item[@flag!='x'][1]", true)).toEqual(['1'])
    expect(ids(FLAGS, "//item[@flag!='x' and @id!='9']", true)).toEqual(['1'])
  })
})

describe('a step the engine cannot read is refused, not answered with no match', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-xml-steps-'))
    file = path.join(dir, 'items.xml')
    fs.writeFileSync(file, ATTRS, 'utf8')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(['//item/..', '/items/item/../item', '/items/child::item', '//item/descendant::item'])('throws the unsupported-step message for --xpath %s', (expression) => {
    expect(() => queryXml(ATTRS, expression, { xpath: expression })).toThrow(/unsupported XPath step/)
  })

  it.each(['items/../item', 'items/child::item', '../items'])('throws the same message for the dot path %s', (expression) => {
    expect(() => queryXml(ATTRS, expression)).toThrow(/unsupported XPath step/)
  })

  it('still reads dotted names and namespace prefixes', () => {
    expect(ids(ATTRS, 'items.item')).toEqual(['1', '2', '3'])
    expect(ids(ATTRS, 'items..item')).toEqual(['1', '2', '3'])
    expect(ids('<a:items xmlns:a="u"><a:item id="1"/></a:items>', '//a:item', true)).toEqual(['1'])
  })

  it.each(['//item/..', '/items/child::item'])('exits 1 from the CLI with the message for --xpath %s', (expression) => {
    let code = -1
    const stderr = captureStderr(() => {
      captureStdout(() => {
        code = runXmlQuery({ file, xpath: expression })
      })
    })
    expect(code).toBe(1)
    expect(stderr).toContain('unsupported XPath step')
    expect(stderr).not.toContain('No elements matched')
  })

  it.each(['items/../item', 'items/child::item'])('exits 1 from the CLI with the message for the path %s without --xpath', (expression) => {
    let code = -1
    const stderr = captureStderr(() => {
      captureStdout(() => {
        code = runXmlQuery({ file, path: expression })
      })
    })
    expect(code).toBe(1)
    expect(stderr).toContain('unsupported XPath step')
    expect(stderr).not.toContain('No elements matched')
  })
})
