/** Guard: an R `%op%` custom operator is a single token, so a quote inside its body never opens a string that hides the definitions after it. Provenance: R syntax (R Language Definition, section 10.1 "Operators": `%any%` binary operators, where `any` is any sequence of characters except `%` and newline). Found in a real R file: a `%"%` spelling left the scanner inside a string, so every later definition vanished from the symbol list. */
import { describe, expect, it } from 'vitest'

import { extractR } from '../../src/languages/r.js'

/** The one symbol named `name`, or a failure that names what was found instead. */
function symbolNamed(source: string[], name: string): { lineStart: number; lineEnd: number } {
  const all = extractR(source.join('\n'), 'x.R').symbols
  const found = all.filter((s) => s.name === name)
  expect(found, `expected exactly one symbol named ${name}, got [${all.map((s) => s.name).join(', ')}]`).toHaveLength(1)
  const s = found[0]
  if (s === undefined) throw new Error('unreachable')
  return { lineStart: s.lineStart, lineEnd: s.lineEnd }
}

/** A function whose body uses `op`, followed by a plain definition that must still be indexed. */
function bodyUsing(op: string): string[] {
  return [
    'uses_op <- function(a, b) {',
    `  a ${op} b`,
    '}',
    '',
    'after_op <- function(z) {',
    '  z',
    '}',
  ]
}

describe('extractR keeps the definitions after a %op% operator', () => {
  it('indexes the definition after a %"% operator, which holds a double quote', () => {
    expect(symbolNamed(bodyUsing('%"%'), 'after_op')).toEqual({ lineStart: 5, lineEnd: 7 })
  })

  it("indexes the definition after a %'% operator, which holds a single quote", () => {
    expect(symbolNamed(bodyUsing("%'%"), 'after_op')).toEqual({ lineStart: 5, lineEnd: 7 })
  })

  it('indexes the definition after a %in% operator', () => {
    expect(symbolNamed(bodyUsing('%in%'), 'after_op')).toEqual({ lineStart: 5, lineEnd: 7 })
  })

  it('indexes the definition after an empty %% operator', () => {
    expect(symbolNamed(bodyUsing('%%'), 'after_op')).toEqual({ lineStart: 5, lineEnd: 7 })
  })

  it('indexes the definition after a backtick-quoted %"% operator definition', () => {
    const source = [
      '`%"%` <- function(a, b) {',
      '  paste(a, b)',
      '}',
      '',
      'after_def <- function(z) {',
      '  z',
      '}',
    ]
    expect(symbolNamed(source, 'after_def')).toEqual({ lineStart: 5, lineEnd: 7 })
  })

  it('still closes a real string that holds a percent sign, and indexes the definition after it', () => {
    const source = [
      'banner <- function() {',
      '  "50% off"',
      '}',
      '',
      'after_str <- function(z) {',
      '  z',
      '}',
    ]
    expect(symbolNamed(source, 'after_str')).toEqual({ lineStart: 5, lineEnd: 7 })
  })
})
