/** Lost definitions in Elixir, Haskell, F#, C# and HTML masking. Every source below is HAND-DERIVED from the language rules (Elixir `?#` char literal, Haskell/F# CPP and offside rule, C# property grammar, HTML comment syntax), not from the extractors' own matchers. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractCsharp } from '../src/languages/csharp.js'
import { maskHtmlNoise } from '../src/languages/common.js'
import { extractElixir } from '../src/languages/elixir.js'
import { extractFSharp } from '../src/languages/fsharp.js'
import { extractHaskell } from '../src/languages/haskell.js'

const span = (symbols: readonly { name: string; lineStart: number; lineEnd: number }[], name: string): [number, number] | undefined => {
  const s = symbols.find((x) => x.name === name)
  return s === undefined ? undefined : [s.lineStart, s.lineEnd]
}

describe('elixir', () => {
  it('a map key named end does not close the function', () => {
    const src = ['defmodule Sample do', '  def build do', '    %{', '      end: 1,', '      other: 2', '    }', '  end', '', '  def after_map do', '    :ok', '  end', 'end', ''].join('\n')
    const { symbols } = extractElixir(src, 'a.ex')
    expect(span(symbols, 'build')).toEqual([2, 7])
    expect(symbols.find((s) => s.name === 'after_map')?.parent).toBe('Sample')
  })

  it('an fn head wrapped over two lines still opens a frame for its end', () => {
    const src = ['defmodule W do', '  def run do', '    f = fn a,', '           b ->', '      a + b', '    end', '    f.(1, 2)', '  end', '', '  def next do', '    :ok', '  end', 'end', ''].join('\n')
    const { symbols } = extractElixir(src, 'a.ex')
    expect(span(symbols, 'run')).toEqual([2, 8])
    expect(symbols.find((s) => s.name === 'next')?.parent).toBe('W')
  })

  it('the character literal ?# is not a comment', () => {
    const src = ['defmodule P do', '  def parse(<<?#, rest::binary>>) do', '    rest', '  end', '', '  def after_parse do', '    :ok', '  end', 'end', ''].join('\n')
    const { symbols } = extractElixir(src, 'a.ex')
    expect(span(symbols, 'parse')).toEqual([2, 4])
    expect(span(symbols, 'after_parse')).toEqual([6, 8])
  })
})

describe('haskell and f# column-0 lines inside a definition', () => {
  it('haskell: a CPP line does not end the definition', () => {
    const src = ['module M where', '', 'run :: Int -> Int', 'run x =', '#if FOO', '  x + 1', '#else', '  x + 2', '#endif', '', 'other :: Int', 'other = 1', ''].join('\n')
    const symbols = extractHaskell(src, 'a.hs')
    expect(span(symbols, 'run')?.[1]).toBeGreaterThanOrEqual(9)
    expect(span(symbols, 'other')?.[0]).toBe(11)
  })

  it('f#: a closing bracket at column 0 does not end the type or the list', () => {
    const src = ['module M', '', 'type Model =', '    { A: int', '      B: int', '}', '', 'let routes = [', '    "a"', '    "b"', ']', '', 'let other = 1', ''].join('\n')
    const symbols = extractFSharp(src, 'a.fs')
    expect(span(symbols, 'Model')?.[1]).toBeGreaterThanOrEqual(6)
    expect(span(symbols, 'routes')?.[1]).toBeGreaterThanOrEqual(11)
    expect(span(symbols, 'other')?.[0]).toBe(13)
  })

  it('f#: a preprocessor line does not end the definition', () => {
    const src = ['module M', '', 'let value =', '#if DEBUG', '    1', '#else', '    2', '#endif', '', 'let other = 1', ''].join('\n')
    const symbols = extractFSharp(src, 'a.fs')
    expect(span(symbols, 'value')?.[1]).toBeGreaterThanOrEqual(8)
  })
})

describe('csharp properties', () => {
  const props = (body: string): string[] => extractCsharp(`public class C\n{\n${body}\n}\n`, 'a.cs').symbols.filter((s) => s.kind === 'var').map((s) => s.name)

  it('finds a property whose arrow stands on the next line', () => {
    expect(props('    public override bool IsReady\n        => true;')).toEqual(['IsReady'])
  })

  it('finds a property with an attribute line above its accessor', () => {
    expect(props('    public int Size\n    {\n        [DebuggerStepThrough]\n        get;\n        private set;\n    }')).toEqual(['Size'])
  })

  it('finds a property whose accessor carries an access modifier', () => {
    expect(props('    public int Count\n    {\n        get;\n        private set;\n    }')).toEqual(['Count'])
  })

  it('does not turn a bare type-and-name line into a property', () => {
    expect(props('    Foo Bar\n        = 3;')).toEqual([])
  })
})

describe('maskHtmlNoise', () => {
  afterEach(() => vi.restoreAllMocks())

  it('an HTML comment that mentions a script tag hides only the comment', () => {
    const page = '<!-- see the <script> tag -->\n<h1>Title</h1>\n<script>var a = 1</script>\n<h2>Next</h2>\n'
    const out = maskHtmlNoise(page)
    expect(out).toContain('<h1>Title</h1>')
    expect(out).toContain('<h2>Next</h2>')
    expect(out).not.toContain('var a')
    expect(out).not.toContain('see the')
    expect(out.length).toBe(page.length)
  })

  it('a comment opener inside a script body is still script text', () => {
    const page = '<script>var s = "<!--"</script>\n<h2>After</h2>\n'
    expect(maskHtmlNoise(page)).toContain('<h2>After</h2>')
  })

  it('does a linear amount of regex work on a page of unclosed openers', () => {
    const page = '<script x\n'.repeat(3000) + '<!-- a --> <![CDATA[ x\n'.repeat(3000)
    const exec = vi.spyOn(RegExp.prototype, 'exec')
    maskHtmlNoise(page)
    expect(exec.mock.calls.length).toBeLessThan(3 * page.length + 1000)
  })
})
