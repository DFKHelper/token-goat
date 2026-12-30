/** A long decimal compares by its exact digits: two decimals that round to the same double are not equal, and `!=` and the order operators agree with `=`. Provenance: HAND-DERIVED. 1234567890123456789.5 and 1234567890123456789.25 differ by 0.25, and both round to 1234567890123456768 as a double (a double near 1.2e18 has a step of 256); the values are typed here, not read off the matcher. */

import { describe, expect, it } from 'vitest'

import { LargeInteger } from '../src/jsonc_text.js'
import { queryJson } from '../src/json_query.js'

const DOC = { items: [{ v: new LargeInteger('1234567890123456789.5'), id: 'a' }] }

function ids(spec: string, doc: unknown = DOC): unknown[] {
  return queryJson(doc, `${spec}.id`).items
}

describe('a long decimal in a filter', () => {
  it('rounds to the same double as its neighbour, which is why the digits must decide', () => {
    expect(Number('1234567890123456789.5')).toBe(Number('1234567890123456789.25'))
  })

  it('is equal to itself and not to a neighbour that rounds to the same double', () => {
    expect(ids('items[v=1234567890123456789.5]')).toEqual(['a'])
    expect(ids('items[v=1234567890123456789.25]')).toEqual([])
  })

  it('!= agrees with =', () => {
    expect(ids('items[v!=1234567890123456789.25]')).toEqual(['a'])
    expect(ids('items[v!=1234567890123456789.5]')).toEqual([])
  })

  it('the order operators agree with =', () => {
    expect(ids('items[v>1234567890123456789.25]')).toEqual(['a'])
    expect(ids('items[v>=1234567890123456789.25]')).toEqual(['a'])
    expect(ids('items[v<1234567890123456789.25]')).toEqual([])
    expect(ids('items[v<=1234567890123456789.25]')).toEqual([])
    expect(ids('items[v>=1234567890123456789.5]')).toEqual(['a'])
    expect(ids('items[v>1234567890123456789.5]')).toEqual([])
    expect(ids('items[v<=1234567890123456789.5]')).toEqual(['a'])
    expect(ids('items[v<1234567890123456789.75]')).toEqual(['a'])
  })

  it('a number written in another form still equals the same value', () => {
    const doc = { items: [{ v: new LargeInteger('1.10'), id: 'a' }, { v: new LargeInteger('1e3'), id: 'b' }] }
    expect(ids('items[v=1.1]', doc)).toEqual(['a'])
    expect(ids('items[v=1000]', doc)).toEqual(['b'])
    expect(ids('items[v!=1.1]', doc)).toEqual(['b'])
    expect(ids('items[v>1.09]', doc)).toEqual(['a', 'b'])
  })
})
