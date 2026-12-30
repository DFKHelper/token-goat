/** Guard: every line-based extractor in the registry stops at the one per-file row cap. Provenance: HAND-DERIVED, the text is generated here with one declaration per index in several syntaxes; the cap is MAX_SYMBOLS_PER_FILE in src/constants.ts. */
import { describe, expect, it } from 'vitest'

import { MAX_SYMBOLS_PER_FILE } from '../src/constants.js'
import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'

const ROWS = MAX_SYMBOLS_PER_FILE + 50

// One block per index, each block in a different syntax so an extractor of any family finds rows in the text it reads.
function generatedText(): string {
  const out: string[] = []
  for (let i = 0; i < ROWS; i++) {
    out.push(
      `class C${i} {`,
      `  void M${i}() { }`,
      '}',
      `<VirtualHost *:${i}>`,
      `  ServerName h${i}.example.com`,
      '</VirtualHost>',
      `h${i}.example.com {`,
      '  respond ok',
      '}',
      `let f${i} x = x`,
      `function g${i}() end`,
      `server { listen ${i}; }`,
      `def e${i}, do: 1`,
    )
  }
  return out.join('\n') + '\n'
}

describe('the row cap of every registered extractor', () => {
  const text = generatedText()

  it('is read from the registry, not a hand-written list', () => {
    expect(Object.keys(ADAPTER_EXTRACTORS).length).toBeGreaterThan(40)
  })

  for (const name of ['csharp', 'dart', 'apache', 'caddy', 'fsharp', 'ocaml', 'lua', 'nginx', 'elixir'] as const) {
    it(`${name} returns exactly the cap on ${ROWS} generated declarations`, () => {
      expect(ADAPTER_EXTRACTORS[name](text, `/x/file.${name}`)).toHaveLength(MAX_SYMBOLS_PER_FILE)
    })
  }

  it('no registered extractor returns more rows than the cap', () => {
    const over: string[] = []
    for (const [name, extract] of Object.entries(ADAPTER_EXTRACTORS)) {
      const n = extract(text, `/x/file.${name}`).length
      if (n > MAX_SYMBOLS_PER_FILE) over.push(`${name}=${n}`)
    }
    expect(over.join(" ")).toBe("")
  })
})
