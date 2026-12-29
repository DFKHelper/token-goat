/** A name used in more than 50 files skips the type check; the answer must say its rows are name matches only. Provenance: HAND-DERIVED, 51 candidate files is one over the limit of 50 that ts_refs.ts holds. */
import { describe, expect, it } from 'vitest'

import { nameOnlyNotice, setAsideJson } from '../src/graph_traversal.js'
import { resolveTypedRefs, type TypedSetAside } from '../src/ts_refs.js'

function candidates(files: number): Array<{ filePath: string; name: string; line: number; col: number; context: string }> {
  return Array.from({ length: files }, (_, i) => ({ filePath: `/nowhere426/f${i}.ts`, name: 'wbMany426', line: 1, col: 0, context: 'x' }))
}

describe('name-only match note', () => {
  it('records how many files a name was matched in when the type check is skipped', () => {
    const acc: TypedSetAside = { rows: 0 }
    const out = resolveTypedRefs({ defFile: '/nowhere426/def.ts', defLineStart: 1, defLineEnd: 1, symbolName: 'wbMany426', candidates: candidates(51) }, acc)
    expect(out).toBeNull()
    expect(acc.nameOnly).toBe(51)
    expect(acc.rows).toBe(0)
  })

  it('prints one line naming the narrower command, and carries a JSON field', () => {
    const acc: TypedSetAside = { rows: 0, nameOnly: 51 }
    expect(nameOnlyNotice(acc, 'wbMany426')).toMatch(/name matches only.*51 files.*--exclude-tests/)
    expect(setAsideJson(acc)).toEqual({ nameOnly: { files: 51 } })
    expect(nameOnlyNotice({ rows: 0 }, 'wbMany426')).toBe('')
    expect(setAsideJson({ rows: 0 })).toEqual({})
  })
})
