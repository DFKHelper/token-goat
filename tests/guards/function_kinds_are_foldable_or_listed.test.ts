/** Every function-shaped kind an adapter emits is either body-foldable or named here with the reason it is not. Fixture provenance: HAND-DERIVED, the exclusion reasons were read off each emitting line in src/languages. The scan reads quoted words in the adapter sources, so a kind built at run time from a variable is not seen; the fold test beside it covers the kinds it names through the real index. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { FOLDABLE_KINDS } from '../../src/code_fold.js'
import { pinnedPopulation } from './population.js'

const LANGUAGES_DIR = path.resolve(__dirname, '../../src/languages')

const FUNCTION_WORD_RE = /'([a-z][a-z0-9_]*(?:function|method|procedure|constructor))'/g

/** Function-shaped words that are not folded, each with its reason. */
const NOT_FOLDED: Readonly<Record<string, string>> = {
  endfunction: 'a block-closing keyword in the Matlab and CMake keyword lists, never a symbol kind',
  defmethod: 'a Lisp definition keyword; the symbol it makes is filed under the folded kind method',
  multimethod: 'a Clojure defmulti, a dispatch declaration with no body of its own to defer',
  apex_constructor: 'an Apex constructor body is short and its range is not yet checked on wrapped headers',
  lwc_api_method: 'an @api member of a component class, listed for navigation; its range is not checked',
}

export function functionWordsIn(source: string): string[] {
  return [...source.matchAll(FUNCTION_WORD_RE)].map((m) => m[1] ?? '')
}

export function unlistedFunctionWords(words: readonly string[], folded: ReadonlySet<string>, excluded: Readonly<Record<string, string>>): string[] {
  return [...new Set(words)].filter((w) => !folded.has(w) && !Object.hasOwn(excluded, w)).sort()
}

describe('function kinds the adapters emit', () => {
  const files = pinnedPopulation({
    what: 'adapter sources under src/languages',
    items: fs.readdirSync(LANGUAGES_DIR).filter((f) => f.endsWith('.ts')),
    floor: 60,
    mustInclude: ['apex.ts', 'sql_idx.ts', 'sfc_idx.ts'],
  })
  const sources = files.map((f) => fs.readFileSync(path.join(LANGUAGES_DIR, f), 'utf8'))
  const words = sources.flatMap(functionWordsIn)

  it('finds the kinds this guard was written for', () => {
    for (const kind of ['sfc_script_function', 'apex_method', 'sql_function', 'sql_procedure']) expect(words).toContain(kind)
  })

  it('has each one in FOLDABLE_KINDS or on the exclusion list', () => {
    expect(unlistedFunctionWords(words, FOLDABLE_KINDS, NOT_FOLDED)).toEqual([])
  })

  it('names no exclusion that is folded or that no adapter emits any more', () => {
    for (const word of Object.keys(NOT_FOLDED)) {
      expect(FOLDABLE_KINDS.has(word), `${word} is folded`).toBe(false)
      expect(words, `${word} still emitted`).toContain(word)
    }
  })

  it('reports a planted function kind that is neither folded nor excluded', () => {
    const planted = functionWordsIn("emit(name, 'zz_planted_method', span)")
    expect(unlistedFunctionWords(planted, FOLDABLE_KINDS, NOT_FOLDED)).toEqual(['zz_planted_method'])
  })
})
