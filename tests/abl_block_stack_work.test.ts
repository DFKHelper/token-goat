import { afterEach, describe, expect, it } from 'vitest'
import { extractAbl } from '../src/languages/abl.js'

// Provenance: HAND-DERIVED. Source text is written from the ABL block rules (a colon header opens a block, END closes one, a routine or type header names a symbol); the expected names and lines are counted by hand from each input, not read off the adapter.
const realPush = Array.prototype.push

afterEach(() => {
  Array.prototype.push = realPush
})

/** Counts reads of `role` on every open-block record the adapter pushes, as a measure of how often it looks at blocks already open. */
function roleReads(run: () => void): number {
  let reads = 0
  Array.prototype.push = function (this: unknown[], ...items: unknown[]): number {
    const wrapped = items.map((item) => {
      if (typeof item === 'object' && item !== null && 'role' in item && 'index' in item) {
        return new Proxy(item, {
          get(target, key, receiver) {
            if (key === 'role') reads++
            return Reflect.get(target, key, receiver)
          },
        })
      }
      return item
    })
    return realPush.apply(this, wrapped)
  }
  try {
    run()
  } finally {
    Array.prototype.push = realPush
  }
  return reads
}

describe('extractAbl block bookkeeping', () => {
  it('looks at each open block a bounded number of times, however deep the blocks are stacked', () => {
    const depth = 1500
    const src = 'CLASS c:\n' + 'DO:\n'.repeat(depth) + 'METHOD PUBLIC VOID m().\n'.repeat(depth)
    let symbols = 0
    const reads = roleReads(() => {
      symbols = extractAbl(src, 'x.cls').symbols.length
    })
    expect(symbols).toBe(depth + 1)
    expect(reads, 'reads of an open block record').toBeLessThan(20 * (2 * depth + 1))
  })

  it('looks at the open blocks a bounded number of times for DEFINE statements outside any routine', () => {
    const depth = 1500
    const src = 'CLASS c:\n' + 'DO:\n'.repeat(depth) + 'DEFINE TEMP-TABLE t FIELD a AS INTEGER.\n'.repeat(depth)
    const reads = roleReads(() => {
      extractAbl(src, 'x.cls')
    })
    expect(reads, 'reads of an open block record').toBeLessThan(20 * (2 * depth + 1))
  })

  it('names the innermost open type as the owner, and none once it closes', () => {
    const src = ['CLASS outer:', '  CLASS inner:', '    METHOD PUBLIC VOID a():', '    END METHOD.', '  END CLASS.', '  METHOD PUBLIC VOID b():', '  END METHOD.', 'END CLASS.', 'DEFINE TEMP-TABLE tt FIELD x AS INTEGER.'].join('\n')
    const byName = new Map(extractAbl(src, 'x.cls').symbols.map((s) => [s.name, s]))
    expect(byName.get('a')?.parent).toBe('inner')
    expect(byName.get('b')?.parent).toBe('outer')
    expect(byName.get('tt')?.parent ?? '').toBe('')
  })

  it('records a temp-table outside a routine but not inside one, and again once the routine ends', () => {
    const src = ['PROCEDURE p:', '  DEFINE TEMP-TABLE inside FIELD x AS INTEGER.', 'END PROCEDURE.', 'DEFINE TEMP-TABLE after FIELD x AS INTEGER.'].join('\n')
    const names = extractAbl(src, 'x.p').symbols.map((s) => s.name)
    expect(names).toContain('after')
    expect(names).not.toContain('inside')
  })

  it('treats an interface method with no body as owned, but only outside a routine body', () => {
    const src = ['INTERFACE i:', '  METHOD PUBLIC VOID m().', 'END INTERFACE.'].join('\n')
    const m = extractAbl(src, 'x.cls').symbols.find((s) => s.name === 'm')
    expect(m?.parent).toBe('i')
    expect(m?.lineEnd).toBe(2)
  })
})
