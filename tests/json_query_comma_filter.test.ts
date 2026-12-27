/** A comma between filter values is refused with a form that works, never answered with rows of nulls. */
// Provenance: HAND-DERIVED. The document is three rows written here; the old answer, [null,null] per row, was seen by running json-query on the built bundle; the working form is the documented `||` filter.
import { describe, expect, it } from 'vitest'

import { parseJsonPath, queryJson } from '../src/json_query.js'

const DOC = { users: [{ name: 'ann', id: 1 }, { name: 'bob', id: 2 }, { name: 'cy', id: 3 }] }

describe('json-query comma inside a filter', () => {
  it('refuses a filter that lists two values and names the || form', () => {
    expect(() => parseJsonPath('users[name=ann,bob]')).toThrow(/\[name=ann \|\| name=bob\]/)
  })

  it('refuses it on the query path too, not as null rows', () => {
    expect(() => queryJson(DOC, 'users[name=ann,bob]')).toThrow(/not a list of values/)
  })

  it('still answers the || form with the two rows', () => {
    expect(queryJson(DOC, 'users[name=ann||name=bob].id').items).toEqual([1, 2])
  })

  it('still projects a list of fields, quoted names with an equals sign included', () => {
    expect(queryJson(DOC, 'users[*][name,id]').items).toEqual([['ann', 1], ['bob', 2], ['cy', 3]])
    expect(() => parseJsonPath('users[*]["a=b",id]')).not.toThrow()
  })
})
