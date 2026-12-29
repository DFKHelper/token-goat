/** Component scripts list their interface, type and enum declarations, each with its whole range, and nothing a string or a template merely spells like one. */
import { describe, expect, it } from 'vitest'

import { extractAstro, extractSvelte, extractVue } from '../src/languages/sfc_idx.js'
import { expectFast, LINE_50K } from './helpers/pathological_scan.js'

type Shape = readonly [kind: string, name: string, start: number, end: number]

function typeRows(symbols: ReadonlyArray<{ kind: string; name: string; lineStart: number; lineEnd: number }>): Shape[] {
  return symbols.filter((s) => s.kind === 'interface' || s.kind === 'type' || s.kind === 'enum').map((s) => [s.kind, s.name, s.lineStart, s.lineEnd] as const)
}

// HAND-DERIVED: every expected line is counted from the fixture below, independently of the extractor; the declaration forms come from https://www.typescriptlang.org/docs/handbook/2/everyday-types.html
const SCRIPT = [
  "import { ref } from 'vue'", // 1 (after the script tag)
  'export interface Props {', // 2
  '  label: string', // 3
  '  size?: number', // 4
  '}', // 5
  'interface Empty {}', // 6
  'type Id = string | number', // 7
  'export type Shape =', // 8
  "  | { kind: 'a'; a: number }", // 9
  "  | { kind: 'b'; b: string }", // 10
  'type Box<T> = {', // 11
  '  value: T', // 12
  '}', // 13
  'enum Mode {', // 14
  '  On,', // 15
  '  Off,', // 16
  '}', // 17
  'export const enum Flag { A = 1, B = 2 }', // 18
  'declare type Ghosted = number', // 19
  'const label = ref(0)', // 20
].join('\n')

const EXPECTED: Shape[] = ([
  ['interface', 'Props', 2, 5],
  ['interface', 'Empty', 6, 6],
  ['type', 'Id', 7, 7],
  ['type', 'Shape', 8, 10],
  ['type', 'Box', 11, 13],
  ['enum', 'Mode', 14, 17],
  ['enum', 'Flag', 18, 18],
  ['type', 'Ghosted', 19, 19],
] as Shape[]).map(([k, n, a, b]) => [k, n, a + 1, b + 1] as const)

describe('component scripts list interface, type and enum declarations', () => {
  it('vue: each with its whole range', () => {
    const content = `<script setup lang="ts">\n${SCRIPT}\n</script>\n<template><p>{{ label }}</p></template>\n`
    const rows = typeRows(extractVue(content, 'A.vue').symbols)
    expect(rows).toEqual(EXPECTED)
  })

  it('svelte: each with its whole range', () => {
    const content = `<script lang="ts">\n${SCRIPT}\n</script>\n<p>{label}</p>\n`
    expect(typeRows(extractSvelte(content, 'A.svelte').symbols)).toEqual(EXPECTED)
  })

  it('astro: each with its whole range, counted from the frontmatter fence', () => {
    const content = `---\n${SCRIPT}\n---\n<p>{label}</p>\n`
    expect(typeRows(extractAstro(content, 'A.astro').symbols)).toEqual(EXPECTED)
  })

  it('keeps the function, const and class rows it already listed', () => {
    const content = ['<script setup lang="ts">', 'const a = 1', 'function f() {', '  return 1', '}', 'interface I { x: number }', 'class C {', '}', '</script>', ''].join('\n')
    const rows = extractVue(content, 'B.vue').symbols.filter((s) => s.kind !== 'vue_component').map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
    expect(rows).toEqual(['sfc_script_const a 2-2', 'sfc_script_function f 3-5', 'interface I 6-6', 'sfc_script_class C 7-8'])
  })

  it('lists nothing from a template literal, a string, a comment, a nested block or a word that only starts with type', () => {
    const content = [
      '<script setup lang="ts">',
      'const doc = `', // 2
      'interface Ghost {', // 3
      'type Fake = string', // 4
      'enum Never {', // 5
      '`', // 6
      "const s = 'type Quoted = number'", // 7
      '// type Commented = string', // 8
      '/*', // 9
      'interface InBlock {', // 10
      '*/', // 11
      'function run() {', // 12
      '  interface Inner { a: 1 }', // 13
      '  type Local = string', // 14
      '}', // 15
      'type = 5', // 16
      'type Value', // 17
      'typeof x', // 18
      'types = []', // 19
      'interfaces()', // 20
      'enumerate()', // 21
      '</script>',
      '',
    ].join('\n')
    expect(typeRows(extractVue(content, 'C.vue').symbols)).toEqual([])
  })

  it('ends an Allman interface at its closing brace, and a run of bodiless or unclosed aliases at their own line', () => {
    const allman = ['<script lang="ts">', 'interface A', '{', '  x: 1', '}', 'type Z = 1', '</script>', ''].join('\n')
    expect(typeRows(extractVue(allman, 'D.vue').symbols)).toEqual([['interface', 'A', 2, 5], ['type', 'Z', 6, 6]])
    const run = (line: string) => typeRows(extractVue(`<script lang="ts">\n${line.repeat(2000)}</script>\n`, 'E.vue').symbols)
    for (const line of ['type A =\n', 'type A = [\n']) {
      const rows = run(line)
      expect(rows.length).toBe(2000)
      expect(rows.every(([, , start, end]) => end === start)).toBe(true)
    }
  })

  it('scans hostile lines inside the shared pathological budget', () => {
    for (const line of ['type '.repeat(LINE_50K / 5), 'interface '.repeat(LINE_50K / 10), 'enum {'.repeat(LINE_50K / 6), 'type A<'.repeat(LINE_50K / 7)]) {
      expectFast(() => extractVue(`<script lang="ts">\n${line}\n</script>\n`, 'P.vue'), 'sfc-types')
    }
  })
})
