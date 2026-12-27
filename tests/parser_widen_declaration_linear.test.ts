/** widenToDeclaration reads a declaration's children once per parse, however many names the declaration holds. Provenance: HAND-DERIVED: the fake nodes below carry only the fields the function reads, and the count asserted is the number of times the shared parent's child list is read, a step count and never a time. */
import { describe, expect, it } from 'vitest'

import { widenToDeclaration } from '../src/parser_treesitter.js'
import type { TsNode, TsPoint } from '../src/parser_ts_types.js'

const POINT: TsPoint = { row: 0, column: 0 }

function fakeNode(type: string, parent: TsNode | null, onChildren?: () => void, children: () => TsNode[] = () => []): TsNode {
  return {
    type,
    text: type,
    startPosition: POINT,
    endPosition: POINT,
    get namedChildren(): TsNode[] {
      onChildren?.()
      return children()
    },
    parent,
    previousNamedSibling: null,
    childForFieldName: () => null,
    childrenForFieldName: () => [],
  }
}

describe('widenToDeclaration cost', () => {
  it('reads the child list of a declaration once for a thousand names', () => {
    let reads = 0
    const specs: TsNode[] = []
    const decl: TsNode = fakeNode('variable_declaration', null, () => reads++, () => specs)
    for (let i = 0; i < 1000; i++) specs.push(fakeNode('variable_declarator', decl))
    for (const spec of specs) expect(widenToDeclaration(spec)).toBe(spec)
    expect(reads).toBe(1)
  })

  it('still widens a lone declarator to its declaration', () => {
    const specs: TsNode[] = []
    const decl: TsNode = fakeNode('variable_declaration', null, undefined, () => specs)
    specs.push(fakeNode('variable_declarator', decl))
    expect(widenToDeclaration(specs[0]!)).toBe(decl)
  })
})
