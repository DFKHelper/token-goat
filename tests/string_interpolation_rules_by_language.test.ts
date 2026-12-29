import { describe, it, expect } from 'vitest'

import { stripStringLiterals } from '../src/languages/common.js'
import { parseFixture } from './helpers/parse-fixture.js'

// Which languages read `${expr}` and `{$expr}` as the start of code inside a string. Provenance: FORMAT-DERIVED from each language's own documentation: Kotlin string templates (kotlinlang.org/docs/strings.html, `${expr}`), Dart strings (dart.dev/language/built-in-types#strings, `${expression}`), Scala interpolators (docs.scala-lang.org/overviews/core/string-interpolation.html, `${expr}` in s/f/raw), PHP complex syntax (php.net/manual/en/language.types.string.php, `{$expr}` and `${expr}`); C# (`$"{expr}"` only, learn.microsoft.com/dotnet/csharp/language-reference/tokens/interpolated) and Swift (`\(expr)` only, docs.swift.org/swift-book/documentation/the-swift-programming-language/stringsandcharacters) have neither, so there a dollar sign beside a brace is plain text.
describe('stripStringLiterals interpolation rules apply only to the languages that have them', () => {
  const dollarBrace = 'x = "${a}"; y'
  const braceDollar = 'x = "{$a}"; y'

  it('leaves `${` and `{$` as text by default (C#, Swift, Apex, Zig, Lua)', () => {
    expect(stripStringLiterals(dollarBrace)).toBe('x = "    "; y')
    expect(stripStringLiterals('x = "${"; {')).toBe('x = "  "; {')
    expect(stripStringLiterals(braceDollar)).toBe('x = "    "; y')
    expect(stripStringLiterals('x = "{$"; {')).toBe('x = "  "; {')
  })

  it('reads `${expr}` as code only with dollarBraceHoles (Kotlin, Dart, Scala, PHP)', () => {
    expect(stripStringLiterals(dollarBrace, { dollarBraceHoles: true })).toBe('x = "${a}"; y')
    expect(stripStringLiterals(braceDollar, { dollarBraceHoles: true })).toBe('x = "    "; y')
  })

  it('reads `{$expr}` as code only with braceDollarHoles (PHP)', () => {
    expect(stripStringLiterals(braceDollar, { braceDollarHoles: true })).toBe('x = "{$a}"; y')
    expect(stripStringLiterals(dollarBrace, { braceDollarHoles: true })).toBe('x = "    "; y')
  })

  it('still reads a C# interpolated string hole by its own rule', () => {
    expect(stripStringLiterals('x = $"{a}"; y')).toBe('x = $"{a}"; y')
  })
})

describe('a dollar sign with a brace in a plain string does not lose the next member', () => {
  it('C#: a plain string holding "${" leaves the following method in the index', async () => {
    const content = [
      'class A',
      '{',
      '    void First()',
      '    {',
      '        var s = "${";',
      '    }',
      '    void Second()',
      '    {',
      '    }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.cs', content)
    const second = symbols.find((s) => s.name === 'Second')
    expect(second?.parent).toBe('A')
    expect([second?.lineStart, second?.lineEnd]).toEqual([7, 9])
    expect(symbols.find((s) => s.name === 'First')?.lineEnd).toBe(6)
  })

  it('Swift: a plain string holding "${" leaves the following function in the index', async () => {
    const content = [
      'class A {',
      '    func first() {',
      '        let s = "${"',
      '    }',
      '    func second() {',
      '    }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.swift', content)
    const second = symbols.find((s) => s.name === 'second')
    expect(second?.parent).toBe('A')
    expect([second?.lineStart, second?.lineEnd]).toEqual([5, 6])
  })

  it('Kotlin: a template hole still hides a brace in a nested string', async () => {
    const content = [
      'class A {',
      '    fun first(): String {',
      '        return "${"}"}"',
      '    }',
      '    fun second() {',
      '    }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.kt', content)
    expect([symbols.find((s) => s.name === 'second')?.lineStart, symbols.find((s) => s.name === 'second')?.lineEnd]).toEqual([5, 6])
    expect(symbols.find((s) => s.name === 'first')?.lineEnd).toBe(4)
  })

  it('PHP: both interpolation forms still hide a brace in a nested string', () => {
    const php = { dollarBraceHoles: true, braceDollarHoles: true }
    expect(stripStringLiterals('x = "{$a["}"]}"; {', php)).toBe('x = "{$a[" "]}"; {')
    expect(stripStringLiterals('x = "${a["}"]}"; {', php)).toBe('x = "${a[" "]}"; {')
  })


  it('PHP: a string with a plain dollar sign still leaves the following method in the index', async () => {
    const content = [
      '<?php',
      'class A {',
      '    function first() {',
      '        $a = "{$x} and ${y} and $z";',
      '    }',
      '    function second() {',
      '    }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.php', content)
    expect(symbols.find((s) => s.name === 'first')?.lineEnd).toBe(5)
    expect([symbols.find((s) => s.name === 'second')?.lineStart, symbols.find((s) => s.name === 'second')?.lineEnd]).toEqual([6, 7])
  })

  it('Dart: a template hole in a single-quoted string still hides a brace in a nested string', async () => {
    const content = [
      'class A {',
      "  String first() {",
      "    return '${'}'}';",
      '  }',
      '  void second() {',
      '  }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.dart', content)
    expect(symbols.find((s) => s.name === 'first')?.lineEnd).toBe(4)
    expect([symbols.find((s) => s.name === 'second')?.lineStart, symbols.find((s) => s.name === 'second')?.lineEnd]).toEqual([5, 6])
  })

  it('Scala: an interpolator string still hides a brace in a nested string, a plain one does not open a hole', async () => {
    const content = [
      'object A {',
      '  def first(): String = {',
      '    s"${"}"}"',
      '  }',
      '  def second(): Int = {',
      '    val t = "${"',
      '    1',
      '  }',
      '  def third(): Int = {',
      '    2',
      '  }',
      '}',
      '',
    ].join('\n')
    const { symbols } = await parseFixture('a.scala', content)
    expect(symbols.find((s) => s.name === 'first')?.lineEnd).toBe(4)
    expect(symbols.find((s) => s.name === 'second')?.lineEnd).toBe(8)
    expect([symbols.find((s) => s.name === 'third')?.lineStart, symbols.find((s) => s.name === 'third')?.lineEnd]).toEqual([9, 11])
  })
})
