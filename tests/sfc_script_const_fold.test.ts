/** A long constant in a Vue, Svelte or Astro script block folded nowhere, while the same constant in a plain script did (`variable` is foldable, the component kind `sfc_script_const` was not). Provenance: HAND-DERIVED. The component sources are written here from the reporter's description; their symbols come from the real `extractVue`/`extractSvelte`/`extractAstro` adapters and the folds from the real `planBodyFolds`. */
import { describe, expect, it } from 'vitest'

import { planBodyFolds, type FoldSpan } from '../src/code_fold.js'
import { extractAstro, extractSvelte, extractVue } from '../src/languages/sfc_idx.js'

const TABLE = Array.from({ length: 40 }, (_, i) => `  { id: ${i}, label: 'row ${i}' },`).join('\n')
const SCRIPT = `const rows = [\n${TABLE}\n]\n\nlet total = 0\n$: doubled = total * 2\n\nfunction add(n) {\n  total += n\n}\n`

const SOURCES: Array<[string, (c: string, f: string) => ReturnType<typeof extractVue>, string, string]> = [
  ['Vue', extractVue, 'A.vue', `<script setup>\n${SCRIPT}</script>\n<template><p /></template>\n`],
  ['Svelte', extractSvelte, 'A.svelte', `<script>\n${SCRIPT}</script>\n<p>x</p>\n`],
  ['Astro', extractAstro, 'A.astro', `---\n${SCRIPT}---\n<p>x</p>\n`],
]

describe.each(SOURCES)('%s script constant fold', (_label, extract, file, source) => {
  const symbols = extract(source, file).symbols
  const spans: FoldSpan[] = symbols.map((s) => ({ name: s.name, kind: s.kind, lineStart: s.lineStart, lineEnd: s.lineEnd }))
  const lines = source.split('\n')
  const rows = lines.map((_text, i) => ({ no: i + 1 }))

  it('reads the long constant as a script constant', () => {
    expect(spans.find((s) => s.name === 'rows')?.kind).toBe('sfc_script_const')
  })

  it('folds the body of the long constant', () => {
    const folds = planBodyFolds(rows, spans, 8, 20).filter((f) => f.kind === 'body')
    expect(folds.map((f) => f.name)).toContain('rows')
  })

  it('leaves a short constant, a reactive declaration and a component span unfolded', () => {
    const folded = planBodyFolds(rows, spans, 8, 20).map((f) => f.name)
    expect(folded).not.toContain('total')
    expect(folded).not.toContain('doubled')
    expect(folded.filter((n) => /^A$/.test(n))).toEqual([])
  })
})
