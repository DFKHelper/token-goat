// Fixtures: HAND-DERIVED from the TypeScript grammar, where `a + b + c` nests one binary_expression per operator, so N joined strings are N levels deep.
import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

const joined = (n: number): string => Array.from({ length: n }, (_, i) => `'p${i}'`).join(' +\n  ')

describe('a deeply nested expression in a TypeScript file', () => {
  it('keeps full symbol bodies and references after 2000 joined strings', async () => {
    const src = `export const text = ${joined(2000)}\n\nexport function after(n: number): number {\n  return helper(n)\n}\n\nfunction helper(n: number): number {\n  return n\n}\n`
    const result = await parseFixture('deep.ts', src)
    const after = result.symbols.find((s) => s.name === 'after')
    const helper = result.symbols.find((s) => s.name === 'helper')
    expect(after).toBeDefined()
    expect(helper).toBeDefined()
    // The simple-reader fallback stores one-line rows; a tree-sitter row spans the whole body.
    expect(after!.lineEnd).toBeGreaterThan(after!.lineStart)
    expect(result.refs.some((r) => r.name === 'helper' && r.context === 'after')).toBe(true)
  })

  it('keeps the symbol order of an ordinary file', async () => {
    const result = await parseFixture('order.ts', 'class Alpha {\n  method() {}\n}\nfunction beta() { return 1 }\nfunction gamma() { return beta() }\n')
    expect(result.symbols.map((s) => s.name)).toEqual(['Alpha', 'method', 'beta', 'gamma'])
    expect(result.refs.find((r) => r.name === 'beta')?.context).toBe('gamma')
  })
})
