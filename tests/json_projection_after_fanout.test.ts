import { describe, expect, it } from 'vitest'

import { parseJsonPath, queryJson } from '../src/json_query.js'

// Provenance: HAND-DERIVED from the reported symptom: a projection over an array reached after a [*] fan-out returned nulls. The document is made up.
const GROUPS = {
  groups: [
    { name: 'a', members: [{ id: 1, role: 'x' }, { id: 2, role: 'y' }] },
    { name: 'b', members: [{ id: 3, role: 'z' }] },
  ],
}

describe('JSON projection over an array reached after a fan-out', () => {
  it('projects each element of the array into a tuple instead of nulls', () => {
    const res = queryJson(GROUPS, 'groups[*].members[id, role]')
    expect(res.fanned).toBe(true)
    expect(res.items).toEqual([
      [1, 'x'],
      [2, 'y'],
      [3, 'z'],
    ])
  })

  it('projects each element of the array into an object instead of nulls', () => {
    const res = queryJson(GROUPS, 'groups[*].members{id, role}')
    expect(res.items).toEqual([
      { id: 1, role: 'x' },
      { id: 2, role: 'y' },
      { id: 3, role: 'z' },
    ])
  })

  it('refuses an empty entry between commas in a list or object projection', () => {
    expect(() => parseJsonPath('members[*].[id,,name]')).toThrow(/empty field expression/)
    expect(() => parseJsonPath('members[*].{id,,name}')).toThrow(/empty field expression/)
  })
})
