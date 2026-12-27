import { describe, expect, it } from 'vitest'
import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'
import { findCsharpRegionHeaders } from '../src/section_regions.js'

// Fixtures are HAND-DERIVED from the C# lexical rules: a `#` directive line is not code, so an apostrophe in it is text; in an interpolated verbatim string `{{` is an escaped brace, not a hole.

function methodSpans(content: string): Record<string, string> {
  const symbols = ADAPTER_EXTRACTORS.csharp(content, 'Store.cs').filter((s) => s.kind === 'method' || s.kind === 'class')
  return Object.fromEntries(symbols.map((s) => [s.name, `${s.lineStart}-${s.lineEnd}`]))
}

describe('C# preprocessor directive text does not open a character literal', () => {
  it('spans methods after a #region line whose label holds an apostrophe', () => {
    // HAND-DERIVED: line numbers counted by hand from the fixture below (1-based).
    const content = [
      'class Store', // 1
      '{', // 2
      '#region User\'s helpers', // 3
      '    public int Count(int x)', // 4
      '    {', // 5
      '        return x;', // 6
      '    }', // 7
      '#endregion', // 8
      '    public int Total() { return 1; }', // 9
      '}', // 10
      'class Other', // 11
      '{', // 12
      '    public void Run()', // 13
      '    {', // 14
      '    }', // 15
      '}', // 16
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Store: '1-10', Count: '4-7', Total: '9-9', Other: '11-16', Run: '13-15' })
  })

  it('spans the same methods when the #region label has no apostrophe', () => {
    // HAND-DERIVED: nearest valid case, the same fixture with the label `User helpers` (already worked before the fix).
    const content = [
      'class Store', // 1
      '{', // 2
      '#region User helpers', // 3
      '    public int Count(int x)', // 4
      '    {', // 5
      '        return x;', // 6
      '    }', // 7
      '#endregion', // 8
      '    public int Total() { return 1; }', // 9
      '}', // 10
      'class Other', // 11
      '{', // 12
      '    public void Run()', // 13
      '    {', // 14
      '    }', // 15
      '}', // 16
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Store: '1-10', Count: '4-7', Total: '9-9', Other: '11-16', Run: '13-15' })
  })

  it('keeps an apostrophe in a #endregion label from swallowing the next method', () => {
    // HAND-DERIVED: sibling row, the apostrophe moved to the closing directive line (line 8).
    const content = [
      'class Store', // 1
      '{', // 2
      '#region helpers', // 3
      '    public int Count(int x)', // 4
      '    {', // 5
      '        return x;', // 6
      '    }', // 7
      '#endregion User\'s helpers', // 8
      '    public void Run()', // 9
      '    {', // 10
      '    }', // 11
      '}', // 12
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Store: '1-12', Count: '4-7', Run: '9-11' })
  })
})

describe('C# interpolated verbatim strings with doubled braces', () => {
  it('ends the string at its quote and spans the method after a doubled-brace literal', () => {
    // HAND-DERIVED: line numbers counted by hand from the fixture below (1-based). `{{` on line 4 is an escaped brace, so the string closes on line 4.
    const content = [
      'class Gen', // 1
      '{', // 2
      '    public string Emit(string name)', // 3
      '    {', // 4
      '        return $@"public class {name} {{";', // 5
      '    }', // 6
      '    public int After() { return 1; }', // 7
      '}', // 8
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Gen: '1-8', Emit: '3-6', After: '7-7' })
  })

  it('handles the @$ spelling of the same interpolated verbatim string', () => {
    // HAND-DERIVED: sibling row, `@$"` order instead of `$@"`, the same doubled-brace literal.
    const content = [
      'class Gen', // 1
      '{', // 2
      '    public string Emit(string name)', // 3
      '    {', // 4
      '        return @$"public class {name} {{";', // 5
      '    }', // 6
      '    public int After() { return 1; }', // 7
      '}', // 8
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Gen: '1-8', Emit: '3-6', After: '7-7' })
  })

  it('spans the same method when the interpolated verbatim string has one brace per hole', () => {
    // HAND-DERIVED: nearest valid case, a single hole and no doubled brace (already worked before the fix).
    const content = [
      'class Gen', // 1
      '{', // 2
      '    public string Emit(string name)', // 3
      '    {', // 4
      '        return $@"public class {name}";', // 5
      '    }', // 6
      '    public int After() { return 1; }', // 7
      '}', // 8
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Gen: '1-8', Emit: '3-6', After: '7-7' })
  })

  it('leaves a non-interpolated verbatim string with doubled braces as plain text', () => {
    // HAND-DERIVED: sibling row, `@"..."` with no `$`, where braces are text and `{{` was never a hole.
    const content = [
      'class Gen', // 1
      '{', // 2
      '    public string Emit(string name)', // 3
      '    {', // 4
      '        return @"public class {{";', // 5
      '    }', // 6
      '    public int After() { return 1; }', // 7
      '}', // 8
    ].join('\n')
    expect(methodSpans(content)).toEqual({ Gen: '1-8', Emit: '3-6', After: '7-7' })
  })
})

describe('C# region titles are text, not code', () => {
  // HAND-DERIVED from the C# preprocessing rules: a region directive's text runs to the end of its line and is never lexed, so a slash and star in it opens no comment.
  it('keeps the regions after a #region title holding a slash and star', () => {
    const lines = ['#region Routes /api/*', 'class A {}', '#endregion', '#region Later', 'class B {}', '#endregion']
    expect(findCsharpRegionHeaders(lines).map((h) => [h.heading, h.index, h.endIndex])).toEqual([
      ['Routes /api/*', 0, 3],
      ['Later', 3, 6],
    ])
  })

  it('still ignores a #region line that sits inside a block comment', () => {
    const lines = ['/*', '#region Hidden', '*/', '#region Shown', '#endregion']
    expect(findCsharpRegionHeaders(lines).map((h) => h.heading)).toEqual(['Shown'])
  })
})
