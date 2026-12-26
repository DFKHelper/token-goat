import { describe, expect, it } from 'vitest'
import { queryJson } from '../src/json_query.js'

// Provenance: HAND-DERIVED: expected values are worked from the documented rules, not read off the evaluator. `[*]` fans out over teams, `.members` yields one array per team, and a projection on an array fans out one tuple (or object) per element, as `members.[id, name]` does in json_query.test.ts. Concatenated in team order.
const TEAMS = {
  teams: [
    { name: 'red', members: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] },
    { name: 'blue', members: [{ id: 3, name: 'C' }] },
  ],
}

describe('projections reached after a wildcard over nested arrays', () => {
  it('fans a list projection over each team member array', () => {
    const res = queryJson(TEAMS, 'teams[*].members.[id, name]')
    expect(res.items).toEqual([
      [1, 'A'],
      [2, 'B'],
      [3, 'C'],
    ])
  })

  it('fans an object projection over each team member array', () => {
    const res = queryJson(TEAMS, 'teams[*].members.{id, name}')
    expect(res.items).toEqual([
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
      { id: 3, name: 'C' },
    ])
  })
})
