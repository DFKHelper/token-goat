/** A typedef whose map type is split after its comma carries its own name and the whole range. HAND-DERIVED fixtures: small files written for this test from the Apache Thrift IDL grammar (typedef: `typedef <DefinitionType> <Identifier>`, where a map type is `map<FieldType, FieldType>`, and whitespace, newlines included, may separate any two tokens); ranges are counted by hand from the sample lines. */
import { describe, expect, it } from 'vitest'

import { extractThrift } from '../src/languages/thrift.js'

function spans(src: string): string[] {
  return extractThrift(src, 'a.thrift').symbols.map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('Thrift typedef written over two lines', () => {
  it('names the typedef and covers both lines', () => {
    const src = [
      'typedef map<string,',
      '            list<i32>> Index',
      'struct After {',
      '  1: string id,',
      '}',
    ].join('\n')
    expect(spans(src)).toEqual(['typedef:Index:1-2', 'struct:After:3-5'])
  })

  it('handles a map split over three lines and a trailing semicolon', () => {
    const src = [
      'typedef map<',
      '  string,',
      '  map<i32, string>',
      '> Nested;',
      'const i32 LIMIT = 3',
    ].join('\n')
    expect(spans(src)).toEqual(['typedef:Nested:1-4', 'const:LIMIT:5-5'])
  })

  it('keeps one-line typedefs, a typedef before a struct, and a name that is a type word', () => {
    const src = [
      'typedef i32 MyInt',
      'typedef map<string, string> Pairs;',
      'typedef list<string> string_list',
      'struct After {',
      '  1: string id,',
      '}',
    ].join('\n')
    expect(spans(src)).toEqual(['typedef:MyInt:1-1', 'typedef:Pairs:2-2', 'typedef:string_list:3-3', 'struct:After:4-6'])
  })
})
