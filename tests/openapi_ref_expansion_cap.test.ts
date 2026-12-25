import { describe, expect, it } from 'vitest'
import { extractOperations } from '../src/openapi_query.js'

// Provenance: HAND-DERIVED: N=8 gives 13,700 schema copies, the sum of 7!/(7-k)! for k=0..7, counted by hand.
function mutuallyLinkedSpec(n: number): unknown {
  const schemas: Record<string, unknown> = {}
  for (let i = 0; i < n; i++) {
    const props: Record<string, unknown> = { name: { type: 'string' } }
    for (let j = 0; j < n; j++) if (j !== i) props[`p${j}`] = { $ref: `#/components/schemas/S${j}` }
    schemas[`S${i}`] = { type: 'object', properties: props }
  }
  return {
    openapi: '3.0.0',
    paths: {
      '/x': {
        get: {
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } },
          },
        },
      },
    },
    components: { schemas },
  }
}

describe('openapi $ref expansion limit', () => {
  it('bounds the expansion of mutually linked schemas instead of growing with their simple paths', () => {
    const json = JSON.stringify(extractOperations(mutuallyLinkedSpec(8)))
    expect(json.length).toBeLessThan(500_000)
  })

  it('says in the output when the expansion limit cut a reference', () => {
    const json = JSON.stringify(extractOperations(mutuallyLinkedSpec(8)))
    expect(json).toContain('x-token-goat-cut')
  })

  it('leaves a small acyclic spec fully expanded with no cut marker', () => {
    const spec = {
      openapi: '3.0.0',
      paths: { '/x': { get: { responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } } } } } },
      components: { schemas: { A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } }, B: { type: 'string' } } },
    }
    const json = JSON.stringify(extractOperations(spec))
    expect(json).toContain('"b":{"type":"string"}')
    expect(json).not.toContain('x-token-goat-cut')
  })
})
