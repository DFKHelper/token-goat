/** Source-level test for the F# adapter (src/languages/fsharp.ts), following the shape and mutation-testing discipline `tests/ocaml_idx.test.ts` established: one assertion per rule that can silently regress while a >=1-symbol smoke check stays green. Every fixture below is HAND-DERIVED from the F# Language Specification's lexical rules for comments and string literals (see fsharp.ts's module doc for section citations and the no-internet-access caveat), independently of fsharp.ts's own regexes and masking loop -- not from this repo's extractor. */
import { describe, expect, it } from 'vitest'

import { extractFSharp } from '../src/languages/fsharp.js'

function names(result: readonly { name: string }[]): string[] {
  return result.map((s) => s.name)
}

describe('nested (* *) block comments (F# Language Specification section 3.2, "Comments")', () => {
  it('a definition after the outer close is found; a definition leaked by a non-nesting reader is not', () => {
    const src = [
      '(* outer',
      '(* inner *)',
      'let leakedIfNotNested = 1',
      'still outer *)',
      'let afterComment = 2',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).not.toContain('leakedIfNotNested')
    expect(names(result)).toContain('afterComment')
  })

  it('a definition between the inner close and the outer close is NOT found (still inside the outer comment)', () => {
    const src = [
      '(* outer',
      '(* inner *)',
      'let stillInsideOuter = 1',
      'still outer *)',
      'let afterComment = 2',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).not.toContain('stillInsideOuter')
    expect(names(result)).toContain('afterComment')
  })

  it('a plain (* *) comment with no string inside still closes normally', () => {
    const src = ['(* just a comment *)', 'let realAfter = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('realAfter')
  })
})

describe('a string literal inside a (* *) comment is lexed as a string, so an embedded "*)" does not close the comment (the well-known F# "stray quote in a comment swallows the file" gotcha)', () => {
  it('correct, string-aware behavior: the comment only ends at the real closing "*)", after the string genuinely closes', () => {
    const src = [
      '(* " early *)',
      'let fakeDef = 1',
      'closes string here " really closes now *)',
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })

  it('pins the exact symbol set (not just an absence check), so a regression to naive non-string-aware depth counting is caught precisely', () => {
    const src = [
      '(* " early *)',
      'let fakeDef = 1',
      'closes string here " really closes now *)',
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toEqual(['realAfter'])
  })
})

describe('// line comments', () => {
  it('a // comment masks a fake definition on the same style of line, and a real definition after it is found', () => {
    const src = ['// let fakeDef = 1', 'let realAfter = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })
})

describe('@"..." verbatim strings: "" is the only escape, a backslash is always literal (F# Language Specification, "String, Character, and Byte Array Literals")', () => {
  // NOT independently mutation-discriminating: a doubled `""` sits at two immediately-adjacent positions, so a masker that (wrongly) closes the string at the first of the pair has its very next character be the second of the pair, which the outer masking loop then reopens as a new plain string that scans forward to the same real closer -- the two wrong spans compose back to the same net masked range for a fixture with nothing else between the pair and the real closer. Kept as a correctness/regression pin (same shape ocaml_idx.test.ts documents for its own char-literal-with-equals tests); the trailing-backslash-before-the-closer test below is this rule's actual mutation-discriminating case.
  it('a doubled "" inside a verbatim string does not end the string early: a definition leaked by reading the first quote as a closer is not found', () => {
    const src = [
      String.raw`let quoted = @"a ""quoted"" string"`,
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('quoted')
    expect(names(result)).toContain('realAfter')
  })

  it('mutation-discriminating: a naive backslash-aware masker treats the backslash right before the closing quote as an escape and reads past the real closer; the correct implementation must not', () => {
    // `@"C:\"` -- the trailing backslash is a literal character, not an escape: the string's real content is `C:\` and it closes at that final `"`. A naive masker that treats `\` as an escape character here would see that `"` as escaped (not a closer), so it keeps scanning for the next quote and finds none on the rest of the file -- swallowing `trapDef`'s own line, and every line after it, into the "string".
    const src = [
      String.raw`let winPath = @"C:\"`,
      'let trapDef = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('winPath')
    expect(names(result)).toContain('trapDef')
  })

  it('a normal (non-verbatim) backslash-escaped string used elsewhere still works: contrast for the mutation-discriminating case above', () => {
    const src = [String.raw`let escaped = "C:\\"`, 'let realAfter = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('escaped')
    expect(names(result)).toContain('realAfter')
  })

  it('a normal (non-verbatim) string with the same backslash-n content DOES treat \\n as an escape sequence (contrast case for the same input shape)', () => {
    const src = [
      String.raw`let normal = "C:\temp\n"`,
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('normal')
    expect(names(result)).toContain('realAfter')
  })
})

describe('"""..."""triple-quoted strings (not escape-processed)', () => {
  it('an embedded quote or backslash inside a triple-quoted string does not end it early; only a real run of three quotes closes it', () => {
    const src = [
      String.raw`let tripled = """contains " and \ and "" with no escaping needed"""`,
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('tripled')
    expect(names(result)).toContain('realAfter')
  })

  it('a triple-quoted string spanning lines does not leak a fake definition inside it', () => {
    const src = [
      'let tripled = """line one',
      'let fakeDef = 1',
      'real end"""',
      'let realAfter = 1',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('tripled')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })
})

describe('"..." normal string escaping', () => {
  it('an escaped quote inside a string does not end the string early', () => {
    const src = [String.raw`let notAnEquation = "esc \" still inside"`, 'let realAfter = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('notAnEquation')
    expect(names(result)).toContain('realAfter')
  })

  it('a string literal may span multiple lines, matching OCaml: a line that looks like a definition but is really still inside the string is not found', () => {
    const src = ['let multiline = "line one', 'let fakeDef = 1', 'real end"', 'let realAfter = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(names(result)).toContain('multiline')
    expect(names(result)).not.toContain('fakeDef')
    expect(names(result)).toContain('realAfter')
  })
})

describe('namespace, module, type, exception, and let declarations', () => {
  it('extracts a namespace, a let binding, a type, an exception, and a nested module with its indented member', () => {
    const src = [
      'namespace Sample',
      '',
      'let greet name = "hello, " + name',
      '',
      'type Shape =',
      '  | Circle of float',
      '  | Rectangle of float * float',
      '',
      'exception BadShape of string',
      '',
      'module Inner =',
      '  let id x = x',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    const n = names(result)
    expect(n).toContain('Sample')
    expect(n).toContain('greet')
    expect(n).toContain('Shape')
    expect(n).toContain('BadShape')
    expect(n).toContain('Inner')
    // `let id x = x` is a member of the module at its first member column, so it is listed (see the members describe below).
    expect(n).toContain('id')
  })
})

describe('performance on pathological input', () => {
  it('masks and extracts a ~50KB file of deeply nested block comments and a long verbatim-string run well under 100ms', () => {
    const nested = '(* '.repeat(2000) + 'payload' + ' *)'.repeat(2000)
    const stringInComment = `(* " ${'x'.repeat(20_000)} " *)`
    const longVerbatim = `let bigVerbatim = @"${'y'.repeat(20_000)}"`
    const src = [nested, stringInComment, longVerbatim, 'let realAfter = 1'].join('\n')
    expect(src.length).toBeGreaterThan(50_000)

    const start = performance.now()
    const result = extractFSharp(src, 'test.fs')
    const elapsed = performance.now() - start

    expect(names(result)).toContain('realAfter')
    expect(elapsed).toBeLessThan(100)
  })
})

// Provenance: HAND-DERIVED from the F# Language Specification's lexical rules: `(*)` is the multiplication operator token, not a comment opener (section 3.2); `'"'` is a character literal (section 3.1); `let` takes any run of modifiers (`let inline private f`).
describe('(*) operator, quoted character literal, and stacked let modifiers', () => {
  it('(*) is the multiplication operator, so the definition after it is found', () => {
    const src = ['let times = List.fold (*) 1 [2; 3]', 'let afterTimes = 2', ''].join('\n')
    expect(names(extractFSharp(src, 'test.fs'))).toContain('afterTimes')
  })

  it("'\"' is a character literal, so the quote does not open a string over the next line", () => {
    const src = ["let quote = '\"'", 'let afterQuote = 2', ''].join('\n')
    const result = names(extractFSharp(src, 'test.fs'))
    expect(result).toContain('quote')
    expect(result).toContain('afterQuote')
  })

  it('every modifier in a let is skipped, so the bound name is the one after them', () => {
    const src = ['let inline private helper x = x', 'let mutable internal counter = 0', 'let afterMods = 1', ''].join('\n')
    const result = names(extractFSharp(src, 'test.fs'))
    expect(result).toContain('helper')
    expect(result).toContain('counter')
    expect(result).toContain('afterMods')
    expect(result).not.toContain('private')
    expect(result).not.toContain('internal')
  })
})

// HAND-DERIVED: F# names written between double backticks and attribute lists (F# language reference, "Attributes" and "Identifiers and keywords"), computed from the text of each source line, not from fsharp.ts's regexes.
describe('quoted names and same-line attributes', () => {
  it('lists a function named between double backticks, with the name unquoted', () => {
    const src = ['let ``adds two numbers`` () =', '    ()', 'let plain = 1'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(result.map((s) => [s.name, s.kind, s.lineStart, s.lineEnd])).toEqual([
      ['adds two numbers', 'function', 1, 2],
      ['plain', 'function', 3, 3],
    ])
  })

  it('lists a type and a module named between double backticks', () => {
    const src = ['type ``My Type`` = { A: int }', 'module ``My Mod`` =', '    let one = 1', ''].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(result.filter((s) => s.parent === '').map((s) => [s.name, s.kind])).toEqual([
      ['My Type', 'type'],
      ['My Mod', 'module'],
    ])
  })

  it('lists a definition that carries an attribute list on the same line', () => {
    const src = [
      '[<Fact>] let ``one line fact`` () = ()',
      '[<Struct>] type Point = { X: int }',
      '[<Literal>] let Answer = 42',
      '[<RequireQualifiedAccess; AutoOpen>] [<Foo>] module Both =',
      '    let inside = 1',
      '',
    ].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(result.filter((s) => s.parent === '').map((s) => [s.name, s.kind])).toEqual([
      ['one line fact', 'function'],
      ['Point', 'type'],
      ['Answer', 'function'],
      ['Both', 'module'],
    ])
  })

  it('keeps an attribute on a line of its own as a boundary that lists nothing', () => {
    const src = ['let first = 1', '[<Fact>]', 'let ``second one`` () = ()'].join('\n')
    const result = extractFSharp(src, 'test.fs')
    expect(result.map((s) => [s.name, s.lineStart, s.lineEnd])).toEqual([
      ['first', 1, 1],
      ['second one', 3, 3],
    ])
  })

  it('lists no name for an unterminated backtick pair, a bare attribute, or a list literal at column 0', () => {
    const src = ['let ``broken = 1', '[<Fact>]', '[ 1; 2 ]', '[<Fact>] // trailing', ''].join('\n')
    expect(extractFSharp(src, 'test.fs')).toEqual([])
  })

  it('reads a let whose value is a quoted name as the let, not the value', () => {
    const src = ['let alias = ``other name``', ''].join('\n')
    expect(names(extractFSharp(src, 'test.fs'))).toEqual(['alias'])
  })

  it('names a module declared with an access modifier by its own name', () => {
    const src = ['module private Helpers =', '    let h = 1', ''].join('\n')
    expect(extractFSharp(src, 'test.fs').map((s) => [s.name, s.kind])).toEqual([
      ['Helpers', 'module'],
      ['h', 'function'],
    ])
  })
})

describe('members indented under a module line', () => {
  const MODULE_SRC = [
    'module Ops =',
    '    let add a b =',
    '        let helper = a + b',
    '        helper',
    '    let sub a b = a - b',
    '    type Pair = { A: int }',
    '    module Deep =',
    '        let inner = 1',
    '        let inner2 = 2',
    '',
    'let top = 2',
  ].join('\n')

  it('lists each member with its own span and its module as the parent, and leaves a nested let in a member unlisted', () => {
    const result = extractFSharp(MODULE_SRC, 'test.fs')
    expect(result.map((s) => [s.name, s.kind, s.lineStart, s.lineEnd, s.parent])).toEqual([
      ['Ops', 'module', 1, 10, ''],
      ['add', 'function', 2, 4, 'Ops'],
      ['sub', 'function', 5, 5, 'Ops'],
      ['Pair', 'type', 6, 6, 'Ops'],
      ['Deep', 'module', 7, 10, 'Ops'],
      ['inner', 'function', 8, 8, 'Deep'],
      ['inner2', 'function', 9, 10, 'Deep'],
      ['top', 'function', 11, 11, ''],
    ])
    expect(names(result)).not.toContain('helper')
  })

  it('keeps the module span to its last member, so read of the module still returns the whole body', () => {
    const mod = extractFSharp(MODULE_SRC, 'test.fs').find((s) => s.name === 'Ops')!
    expect(mod.body).toContain('let sub a b = a - b')
    expect(mod.body).not.toContain('let top')
  })

  it('lists members of a module that carries an attribute on its own line and on the same line', () => {
    const src = ['[<AutoOpen>]', 'module A =', '  let a1 = 1', '[<RequireQualifiedAccess>] module B =', '  let b1 = 1', ''].join('\n')
    expect(extractFSharp(src, 'test.fs').map((s) => [s.name, s.parent])).toEqual([
      ['A', ''],
      ['a1', 'A'],
      ['B', ''],
      ['b1', 'B'],
    ])
  })

  it('lists nothing under a type, an alias module, or a file-level module line', () => {
    const src = [
      'module Top',
      'type R() =',
      '    let hidden = 1',
      '    member this.X = 1',
      'module Alias = Other.Mod',
      '    let notAMember = 1',
      'let after = 1',
      '',
    ].join('\n')
    expect(extractFSharp(src, 'test.fs').map((s) => s.name)).toEqual(['Top', 'R', 'Alias', 'after'])
  })

  it('does not list a let indented deeper than the first member, nor one that follows a column-0 line', () => {
    const src = ['module M =', '    let a =', '          let deeper = 1', '          deeper', '    let b = 2', 'let c = 3', '  let notMember = 4', ''].join('\n')
    expect(extractFSharp(src, 'test.fs').map((s) => s.name)).toEqual(['M', 'a', 'b', 'c'])
  })

  it('stops listing members below eight nested modules, so a hostile chain of modules makes a bounded number of rows', () => {
    const chain = Array.from({ length: 3000 }, (_, i) => `${' '.repeat(i)}module M${i} =`).join('\n')
    const result = extractFSharp(chain, 'test.fs')
    expect(result).toHaveLength(9)
    expect(result.map((s) => s.name)).toEqual(Array.from({ length: 9 }, (_, i) => `M${i}`))
  })

  it('reads a block comment and a string at the member column as text, not as members', () => {
    const src = ['module M =', '    (* let inComment = 1 *)', '    let s = "', '    let inString = 1', '    "', '    let real = 2', ''].join('\n')
    expect(extractFSharp(src, 'test.fs').map((s) => s.name)).toEqual(['M', 's', 'real'])
  })
})
