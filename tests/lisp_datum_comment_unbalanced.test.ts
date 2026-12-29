/** A `#;` datum comment holding a paren inside a line comment, a block comment or a character literal still ends at its own closing paren. Provenance, FORMAT-DERIVED: R7RS 2.2 (datum comments, `;` line comments, `#| |#` block comments) and 6.6 (`#\(` is a character), https://small.r7rs.org/attachment/r7rs.pdf; Racket Reference, Reading Comments and Reading Characters, https://docs.racket-lang.org/reference/reader.html. The sources are written for this test and the ranges are counted by hand. */
import { describe, expect, it } from 'vitest'

import { extractRacket } from '../src/languages/racket.js'
import { extractScheme } from '../src/languages/scheme.js'

const adapters = [
  ['scheme', (s: string) => extractScheme(s, 'a.scm')],
  ['racket', (s: string) => extractRacket(s, 'a.rkt')],
] as const

function names(result: { symbols: { name: string }[] }): string[] {
  return result.symbols.map((s) => s.name)
}

describe.each(adapters)('%s datum comment with a hidden paren', (_label, run) => {
  it('ends the datum comment after a paren inside a line comment', () => {
    const src = ['(define (first-fn x)', '  (+ x 1))', '', '#;(define (old-fn x)', '  ; this is broken :(', '  (+ x 2))', '', '(define (second-fn x)', '  (+ x 3))'].join('\n')
    expect(names(run(src))).toEqual(['first-fn', 'second-fn'])
  })

  it('ends the datum comment after a paren inside a block comment', () => {
    const src = ['#;(define (old-fn x)', '  #| unbalanced ( here |#', '  (+ x 2))', '', '(define (live-fn x)', '  x)'].join('\n')
    expect(names(run(src))).toEqual(['live-fn'])
  })

  it('ends the datum comment after a paren character literal', () => {
    const src = ['#;(define (old-fn x)', '  (list #\\( x))', '', '(define (live-fn x)', '  x)'].join('\n')
    expect(names(run(src))).toEqual(['live-fn'])
  })

  it('still elides a plain commented definition and keeps the ones around it', () => {
    const src = ['(define (a) 1)', '#;(define (b) 2)', '(define (c) 3)'].join('\n')
    expect(names(run(src))).toEqual(['a', 'c'])
  })
})
