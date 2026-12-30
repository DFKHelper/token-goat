/** Source-level test for the OCaml adapter (src/languages/ocaml.ts), following the shape and mutation-testing discipline `tests/haskell_idx.test.ts` established: one assertion per rule that can silently regress while a >=1-symbol smoke check stays green. Every fixture below is HAND-DERIVED from The OCaml Manual's Lexical conventions chapter (https://v2.ocaml.org/manual/lex.html), independently of ocaml.ts's own regexes and masking loop -- not from this repo's extractor. */
import { describe, expect, it } from 'vitest'

import { extractOcaml } from '../src/languages/ocaml.js'

function names(result: readonly { name: string }[]): string[] {
  return result.map((s) => s.name)
}

describe('nested (* *) block comments (The OCaml Manual, "Comments", https://v2.ocaml.org/manual/lex.html#sss:lex:comments)', () => {
  it('a definition after the outer close is found; a definition leaked by a non-nesting reader is not', () => {
    const src = [
      '(* outer',
      '(* inner *)',
      'let leakedIfNotNested = 1',
      'still outer *)',
      'let afterComment = 2',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).not.toContain('leakedIfNotNested')
    expect(names(result)).toContain('afterComment')
  })

  it('a plain (* *) comment with no string inside still closes normally', () => {
    const src = ['(* just a comment *)', 'let realAfter = 1'].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('realAfter')
  })
})

describe('a string literal inside a comment is lexed as a string, so an embedded "*)" does not close the comment (manual: "Comments do not occur inside string or character literals")', () => {
  it('correct, string-aware behavior: the comment only ends at the real closing "*)", after the string genuinely closes -- everything up to then, including a line that looks like a top-level definition, stays inside the comment', () => {
    const src = [
      '(* " early *)',
      'let fakeDef = 1',
      'closes string here " really closes now *)',
      'let realAfter = 1',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })

  it('pins the exact symbol set (not just an absence check), so a regression to naive non-string-aware depth counting is caught precisely: a naive masker closes the comment right after "leaked comment", making fakeDef live code', () => {
    const src = [
      '(* " early *)',
      'let fakeDef = 1',
      'closes string here " really closes now *)',
      'let realAfter = 1',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toEqual(['realAfter'])
  })
})

describe('{id|...|id} quoted string literals (manual, "String literals", https://v2.ocaml.org/manual/lex.html#sss:stringliterals)', () => {
  it('a quoted string body is not interpreted specially: an embedded quote or backslash does not end the string early or need escaping', () => {
    const src = [String.raw`let quoted = {|contains " and \ with no escaping needed|}`, 'let realAfter = 1'].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('quoted')
    expect(names(result)).toContain('realAfter')
  })

  it('a quoted string with a non-empty id only closes at the matching "|id}", not at a bare "|}": a definition leaked by a bare-"|}" reader is not found', () => {
    const src = [
      'let quoted = {tag|opens here |} inside',
      'let shouldStayMasked = 999',
      'still inside the string|tag}',
      'let realAfter = 1',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('quoted')
    expect(names(result)).not.toContain('shouldStayMasked')
    expect(names(result)).toContain('realAfter')
  })
})

describe('"..." string escaping (manual, "String literals")', () => {
  it('an escaped quote inside a string does not end the string early: a bare identifier does not get promoted by leftover string content', () => {
    const src = [String.raw`let notAnEquation = "esc \" still inside"`, 'let realAfter = 1'].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('notAnEquation')
    expect(names(result)).toContain('realAfter')
  })

  it('a string literal may span multiple lines (manual: no bare-newline safety net, unlike Haskell); a line that looks like a definition but is really still inside the string is not found', () => {
    const src = ['let multiline = "line one', 'let fakeDef = 1', 'real end"', 'let realAfter = 1'].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('multiline')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })
})

describe("'a type-variable vs 'c' character-literal disambiguation (manual, \"Character literals\")", () => {
  it("a bare type-variable tick ('a) is not treated as an unterminated character literal that scans forward for the next quote: a later definition, and a later string containing an apostrophe, are both still found on their own lines", () => {
    // If a masker mistook this `'a` for a Haskell-style character literal and scanned forward for the next `'` to close it (rather than requiring the closing quote at the fixed lookahead a real OCaml character literal always has), it would find the apostrophe inside "it's fine" on a much later line and blank everything in between -- swallowing realAfter's own line.
    const src = ["let f : 'a -> int = fun x -> 0", `let realAfter = "it's fine"`].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('f')
    expect(names(result)).toContain('realAfter')
  })

  // The next two are correctness/regression pins, not independently mutation-discriminating: a top-level `let name = ...` binding's name is captured from the prefix before `=`, so how the RHS character literal is masked cannot change whether `name` itself is found here (that dependency only shows up when masking a literal's content wrongly crosses into a NEW line, as pinned by the type-variable/multi-line-string tests above).
  it("a character literal containing '=' does not error and still yields its binding's name", () => {
    const src = ["let notAnEquation = '='", '', 'let realAfter = 1'].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('notAnEquation')
    expect(names(result)).toContain('realAfter')
  })

  it("an escaped character literal ('\\n', '\\'', '\\065') does not error and still yields its binding's name", () => {
    const src = [
      String.raw`let newline = '\n'`,
      String.raw`let quote = '\''`,
      String.raw`let numeric = '\065'`,
      'let realAfter = 1',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    expect(names(result)).toContain('newline')
    expect(names(result)).toContain('quote')
    expect(names(result)).toContain('numeric')
    expect(names(result)).toContain('realAfter')
  })
})

describe('module, type, exception, class, and let declarations', () => {
  it('extracts a let binding, a type, an exception, a class, and a module', () => {
    const src = [
      'let greet name = "hello, " ^ name',
      '',
      'type shape =',
      '  | Circle of float',
      '  | Rectangle of float * float',
      '',
      'exception Bad_shape of string',
      '',
      'class sizeable =',
      '  object',
      '    method size = 0.0',
      '  end',
      '',
      'module Sample = struct',
      '  let id x = x',
      'end',
    ].join('\n')
    const result = extractOcaml(src, 'test.ml')
    const n = names(result)
    expect(n).toContain('greet')
    expect(n).toContain('shape')
    expect(n).toContain('Bad_shape')
    expect(n).toContain('sizeable')
    expect(n).toContain('Sample')
    // `let id x = x`, nested inside the module, is indented and so is not a top-level boundary.
    expect(n).not.toContain('id')
  })
})

describe('performance on pathological input', () => {
  it('masks and extracts a ~50KB file of deeply nested block comments and a long string-in-comment run well under 100ms', () => {
    const nested = '(* '.repeat(2000) + 'payload' + ' *)'.repeat(2000)
    const stringInComment = `(* " ${'x'.repeat(20_000)} " *)`
    const longString = `let bigString = "${'y'.repeat(20_000)}"`
    const src = [nested, stringInComment, longString, 'let realAfter = 1'].join('\n')
    expect(src.length).toBeGreaterThan(50_000)

    const start = performance.now()
    const result = extractOcaml(src, 'test.ml')
    const elapsed = performance.now() - start

    expect(names(result)).toContain('realAfter')
    expect(elapsed).toBeLessThan(100)
  })
})

describe('a nested module keeps its closing `end` (The OCaml Manual, "Module expressions", https://v2.ocaml.org/manual/modules.html)', () => {
  // HAND-DERIVED: `module M = struct ... end` is one module expression, so its last line is the `end`.
  const src = ['let before = 1', 'module Inner = struct', '  let deep x = x', 'end', '', 'let after = 2', ''].join('\n')

  it('spans the column-0 `end` that closes `struct`', () => {
    const inner = extractOcaml(src, 'lib.ml').find((s) => s.name === 'Inner')!
    expect([inner.lineStart, inner.lineEnd]).toEqual([2, 5])
    expect(inner.body.split('\n')).toContain('end')
  })

  it('does not run the last symbol past EOF when the file ends in a newline', () => {
    const after = extractOcaml(src, 'lib.ml').find((s) => s.name === 'after')!
    expect([after.lineStart, after.lineEnd]).toEqual([6, 6])
  })
})

describe('signature files (.mli) and recursive modules', () => {
  // FORMAT-DERIVED: The OCaml Manual, "Module system" (val-specifications in signatures) and "module rec"; cited from memory, not re-read this run.
  it('a val specification in an .mli signature is indexed as a function', () => {
    const src = ['val add : int -> int -> int', 'val ( +! ) : int -> int -> int', 'val after : int'].join('\n')
    expect(names(extractOcaml(src, 'lib.mli'))).toEqual(expect.arrayContaining(['add', '+!', 'after']))
  })

  it('a recursive module declared with module rec is indexed under its own name', () => {
    const src = 'module rec Even : sig val f : int -> bool end = struct let f _ = true end\nlet after = 1\n'
    expect(names(extractOcaml(src, 'even.ml'))).toContain('Even')
  })
})

// HAND-DERIVED: `and` continues a `let rec`, `type`, `module rec` or `class` group (The OCaml Manual, "Module expressions", "Type definitions" and "Class definitions"); each expectation is read off the fixture text, not off ocaml.ts's regexes.
describe('`and` continuations list with the kind of the group they continue', () => {
  it('lists the functions, types, modules and classes that follow `and`', () => {
    const src = [
      'let rec f x = g x',
      'and g x = f x',
      'and (+++) a b = a',
      'type t = A',
      "and 'a u = B of 'a",
      'module rec M : S = struct end',
      'and N : S = struct end',
      'class c = object end',
      'and d = object end',
      '',
    ].join('\n')
    expect(extractOcaml(src, 'a.ml').map((s) => [s.name, s.kind, s.lineStart, s.lineEnd])).toEqual([
      ['f', 'function', 1, 1],
      ['g', 'function', 2, 2],
      ['+++', 'function', 3, 3],
      ['t', 'type', 4, 4],
      ['u', 'type', 5, 5],
      ['M', 'module', 6, 6],
      ['N', 'module', 7, 7],
      ['c', 'class', 8, 8],
      ['d', 'class', 9, 9],
    ])
  })

  it('gives an `and` function a span that runs to the next column-0 line, so read returns its whole body', () => {
    const src = ['let rec a x = 1', 'and b x =', '  let y = x in', '  y', 'let c = 3', ''].join('\n')
    const b = extractOcaml(src, 'a.ml').find((s) => s.name === 'b')!
    expect([b.lineStart, b.lineEnd]).toEqual([2, 4])
    expect(b.body).toContain('let y = x in')
  })

  it('lists nothing for an `and` that is indented, follows no group, or names a constraint, tuple or hole', () => {
    const src = [
      'open Foo',
      'and orphan = 1',
      'let x = 1',
      'and type z = int',
      'and module Q = R',
      'and (a, b) = (1, 2)',
      'and () = ()',
      'let outer =',
      '  let p = 1',
      '  and q = 2 in',
      '  p + q',
      '',
    ].join('\n')
    expect(names(extractOcaml(src, 'a.ml'))).toEqual(['x', 'outer'])
  })

  it('lists no function for a top-level tuple pattern, and still lists an operator definition', () => {
    // HAND-DERIVED from the manual's "let-binding" grammar (https://v2.ocaml.org/manual/expr.html#sss:expr-let): a parenthesized pattern with a comma binds several values and is no function name, while `( + )` names an operator.
    const src = ['let (a, b) = (1, 2)', 'let ( +++ ) x y = x + y', 'let f = 1', ''].join('\n')
    expect(names(extractOcaml(src, 'a.ml'))).toEqual(['+++', 'f'])
  })

  it('does not carry a group across a definition of another kind', () => {
    const src = ['type t = A', 'let f = 1', 'and g = 2', 'exception E', 'and h = 3', ''].join('\n')
    expect(extractOcaml(src, 'a.ml').map((s) => [s.name, s.kind])).toEqual([
      ['t', 'type'],
      ['f', 'function'],
      ['g', 'function'],
      ['E', 'exception'],
    ])
  })
})
