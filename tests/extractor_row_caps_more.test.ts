/** Guard: the symbol and reference rows of these extractors stop at the one per-file row cap. Provenance: HAND-DERIVED, each file is generated here with one declaration, element or call per index in the language's own syntax; the cap is MAX_SYMBOLS_PER_FILE in src/constants.ts. */
import { describe, expect, it } from 'vitest'

import { MAX_SYMBOLS_PER_FILE } from '../src/constants.js'
import { extractR } from '../src/languages/r.js'
import { extractLwcJavaScript, extractLwcTemplate, extractSalesforceMarkup } from '../src/languages/salesforce_frontend.js'
import { extractAstro, extractSvelte, extractVue } from '../src/languages/sfc_idx.js'
import { extractScala } from '../src/languages/scala.js'
import { extractSwift } from '../src/languages/swift.js'
import { extractEjs, extractErb, extractHandlebars, extractJinja2, extractNunjucks, extractTwig } from '../src/languages/templates_idx.js'
import { extractZig } from '../src/languages/zig.js'

const ROWS = MAX_SYMBOLS_PER_FILE + 50

function repeat(head: readonly string[], one: (i: number) => string, tail: readonly string[] = []): string {
  const out = [...head]
  for (let i = 0; i < ROWS; i++) out.push(one(i))
  out.push(...tail)
  return out.join('\n') + '\n'
}

type Result = { symbols: readonly unknown[]; refs?: readonly unknown[] }

const SCRIPT_CALLS = repeat(['<script>'], (i) => `function f${i}() { call${i}() }`, ['</script>'])
const MARKUP = repeat(['<template>'], (i) => `<Comp${i} />`, ['</template>', '<script>', 'export default {}', '</script>'])

const CASES: Array<[string, () => Result]> = [
  ['zig', () => extractZig(repeat([], (i) => `pub fn z${i}() void {}`), '/x/a.zig')],
  ['swift', () => extractSwift(repeat([], (i) => `func s${i}() {}`), '/x/a.swift')],
  ['swift members', () => extractSwift(repeat(['class Big {'], (i) => `  func s${i}() {}`, ['}']), '/x/a.swift')],
  ['scala', () => extractScala(repeat([], (i) => `def sc${i}(): Int = 1`), '/x/a.scala')],
  ['scala members', () => extractScala(repeat(['class Big {'], (i) => `  def sc${i}(): Int = 1`, ['}']), '/x/a.scala')],
  ['r', () => extractR(repeat([], (i) => `r${i} <- function() 1`), '/x/a.R')],
  ['lwc script', () => extractLwcJavaScript(repeat(['export default class A extends LightningElement {'], (i) => `  @api m${i}() {}`, ['}']), '/x/lwc/a/a.js')],
  ['lwc properties', () => extractLwcJavaScript(repeat(['export default class A extends LightningElement {'], (i) => `  @api p${i};`, ['}']), '/x/lwc/a/a.js')],
  ['lwc template', () => extractLwcTemplate(repeat(['<template>'], (i) => `<c-child${i} onclick={handle${i}}></c-child${i}>`, ['</template>']), '/x/lwc/a/a.html')],
  ['aura markup', () => extractSalesforceMarkup(repeat(['<aura:component>'], (i) => `<aura:attribute name="a${i}" type="String"/>`, ['</aura:component>']), '/x/aura/a/a.cmp')],
  ['jinja2', () => extractJinja2(repeat([], (i) => `{% macro m${i}() %}x{% endmacro %}`), '/x/a.j2')],
  ['jinja2 blocks', () => extractJinja2(repeat([], (i) => `{% block b${i} %}x{% endblock %}`), '/x/a.j2')],
  ['handlebars', () => extractHandlebars(repeat([], (i) => `{{#each i${i}}}x{{/each}}{{> part${i}}}`), '/x/a.hbs')],
  ['erb', () => extractErb(repeat([], (i) => `<%= render 'part${i}' %>`), '/x/a.erb')],
  ['ejs', () => extractEjs(repeat([], (i) => `<%- include('part${i}') %>`), '/x/a.ejs')],
  ['nunjucks', () => extractNunjucks(repeat([], (i) => `{% macro m${i}() %}x{% endmacro %}`), '/x/a.njk')],
  ['twig', () => extractTwig(repeat([], (i) => `{% block b${i} %}x{% endblock %}`), '/x/a.twig')],
  ['vue calls', () => extractVue(SCRIPT_CALLS, '/x/A.vue')],
  ['vue components', () => extractVue(MARKUP, '/x/A.vue')],
  ['svelte', () => extractSvelte(SCRIPT_CALLS, '/x/A.svelte')],
  ['svelte components', () => extractSvelte(MARKUP, '/x/A.svelte')],
  ['astro', () => extractAstro(repeat(['---'], (i) => `function f${i}() { call${i}() }`, ['---', ...Array.from({ length: ROWS }, (_, i) => `<Comp${i} />`)]), '/x/A.astro')],
]

describe('the row cap of the extractors that had none', () => {
  it.each(CASES)('%s keeps symbols and references at or under the cap', (_label, run) => {
    const result = run()
    expect(result.symbols.length).toBeLessThanOrEqual(MAX_SYMBOLS_PER_FILE)
    expect(result.refs?.length ?? 0).toBeLessThanOrEqual(MAX_SYMBOLS_PER_FILE)
  })

  it('generates more rows than the cap, so a pass is not a short file', () => {
    expect(ROWS).toBeGreaterThan(MAX_SYMBOLS_PER_FILE)
    expect(SCRIPT_CALLS.split('\n').length).toBeGreaterThan(MAX_SYMBOLS_PER_FILE)
  })
})
