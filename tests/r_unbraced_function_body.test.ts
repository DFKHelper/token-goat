/** An R function whose body has no braces spans its whole body expression, and nearby shapes keep their span. HAND-DERIVED fixtures: small files written for this test from the R Language Definition (https://cran.r-project.org/doc/manuals/r-release/R-lang.html, sections 3.1 and 10.1: a function body is any one expression, and an expression goes on across a line end after a binary operator or inside an open bracket); ranges are counted by hand from the sample lines. */
import { describe, expect, it } from 'vitest'

import { extractR } from '../src/languages/r.js'

function spans(src: string): string[] {
  return extractR(src, 'a.R').symbols.map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('R function with a body that has no braces', () => {
  it('spans a body on the line after a wrapped signature', () => {
    const src = [
      'add <- function(x,',
      '                y = 2,',
      '                z = 3)',
      '  x + y + z',
      '',
      'next_one <- function(a) a',
    ].join('\n')
    expect(spans(src)).toEqual(['function:add:1-4', 'function:next_one:6-6'])
  })

  it('spans a pipeline body written over several lines', () => {
    const src = [
      'clean <- function(df)',
      '  df |>',
      '    filter(a > 1) |>',
      '    select(a, b)',
      '',
      'z <- 1',
    ].join('\n')
    expect(spans(src)).toEqual(['function:clean:1-4'])
  })

  it('spans a body whose call arguments are wrapped', () => {
    const src = [
      'total <- function(x) sum(x,',
      '                         na.rm = TRUE)',
      '# a comment',
      '',
      'other <- function(y) {',
      '  y',
      '}',
    ].join('\n')
    expect(spans(src)).toEqual(['function:total:1-2', 'function:other:5-7'])
  })

  it('keeps a one-line body, a braced body, and a signature with no body', () => {
    const src = [
      'square <- function(x) x * x',
      'cube <- function(x) {',
      '  x^3',
      '}',
      'dangling <- function(x)',
      'after <- function(y) y',
    ].join('\n')
    expect(spans(src)).toEqual(['function:square:1-1', 'function:cube:2-4', 'function:dangling:5-5', 'function:after:6-6'])
  })

  it('stops a body that never closes its bracket at the first line', () => {
    const src = ['broken <- function(x) foo(', 'next_one <- function(y) y'].join('\n')
    expect(spans(src)).toEqual(['function:broken:1-1', 'function:next_one:2-2'])
  })
})
