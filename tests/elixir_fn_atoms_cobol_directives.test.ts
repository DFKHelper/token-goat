/** Elixir `fn` that is an atom, key or field must not open a block or a wait; COBOL directive and END-EXEC lines must not hide the header after them. */
import { describe, expect, it } from 'vitest'

import { extractCobol } from '../src/languages/cobol.js'
import { extractElixir } from '../src/languages/elixir.js'

function elixir(src: string): string[] {
  return extractElixir(src, 'm.ex').symbols.map((s) => `${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('Elixir wrapped do: body', () => {
  // HAND-DERIVED: line numbers counted by hand; `do: %{` wrapped over several lines is the shape `mix format` emits for a long one-liner.
  it('ends a def whose do: value is a multi-line map at the closing bracket', () => {
    const src = ['defmodule M do', '  def spec(opts),', '    do: %{', '      a: 1,', '      b: 2', '    }', '', '  def next, do: 1', 'end'].join('\n')
    expect(elixir(src)).toEqual(['M 1-9', 'spec 2-6', 'next 8-8'])
  })

  it('ends a one-line do: def on its own line, as before', () => {
    const src = ['defmodule M do', '  def a(x),', '    do: x + 1', '  def b, do: 2', 'end'].join('\n')
    expect(elixir(src)).toEqual(['M 1-5', 'a 2-3', 'b 4-4'])
  })

  it('stops an unclosed do: bracket at the next line that is not indented deeper', () => {
    const src = ['defmodule M do', '  def a(x),', '    do: foo(', '  def b, do: 2', 'end'].join('\n')
    expect(elixir(src)).toEqual(['M 1-5', 'a 2-3', 'b 4-4'])
  })
})

function cobol(lines: string[]): string[] {
  return extractCobol(lines.join('\n'), 'p.cbl').symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('Elixir fn as atom, key or field', () => {
  // HAND-DERIVED: line numbers counted by hand; the syntax follows the Elixir reference (atoms `:fn`, keyword keys `fn:`, access `.fn`).
  const wrap = (body: string[]): string => ['defmodule M do', ...body, '  def last, do: 1', 'end'].join('\n')

  it('keeps later definitions after an atom :fn line', () => {
    const src = wrap(['  def a do', '    x = :fn', '  end', '  def b do', '    :ok', '  end'])
    expect(elixir(src)).toEqual(['M 1-9', 'a 2-4', 'b 5-7', 'last 8-8'])
  })

  it('keeps later definitions after a map key fn: line', () => {
    const src = wrap(['  def a do', '    %{fn: 1', '    }', '  end', '  def b do', '    :ok', '  end'])
    expect(elixir(src)).toEqual(['M 1-10', 'a 2-5', 'b 6-8', 'last 9-9'])
  })

  it('keeps later definitions after a .fn field line', () => {
    const src = wrap(['  def a(s) do', '    s.fn', '  end', '  def b do', '    :ok', '  end'])
    expect(elixir(src)).toEqual(['M 1-9', 'a 2-4', 'b 5-7', 'last 8-8'])
  })

  it('ends a fn wait at the next def, defmodule or end line', () => {
    // A `fn` head wrapped over lines that never reaches an arrow: the next definition must still be read.
    const src = wrap(['  def a do', '    run(fn x,', '  end', '  def b do', '    :ok', '  end'])
    expect(elixir(src)).toContain('b 5-7')
    expect(elixir(src)).toContain('last 8-8')
  })

  it('still reads a real multi-line fn whose clauses start on the next line', () => {
    const src = wrap(['  def a(l) do', '    Enum.reduce(l, 0, fn x,', '      acc ->', '        x + acc', '    end)', '  end', '  def b do', '    :ok', '  end'])
    expect(elixir(src)).toEqual(['M 1-12', 'a 2-7', 'b 8-10', 'last 11-11'])
  })
})

describe('COBOL header after a directive or END-EXEC without a period', () => {
  // HAND-DERIVED: free format, reference format per IBM Enterprise COBOL for z/OS: a paragraph name starts a sentence.
  it('keeps a paragraph after a $SET line without a period', () => {
    expect(
      cobol(['IDENTIFICATION DIVISION.', 'PROGRAM-ID. P.', 'PROCEDURE DIVISION.', '$SET ANSI85', 'MAIN-PARA.', '    STOP RUN.']),
    ).toContain('paragraph MAIN-PARA 5-6')
  })

  it('keeps a paragraph after END-EXEC without a period', () => {
    const got = cobol([
      'IDENTIFICATION DIVISION.',
      'PROGRAM-ID. P.',
      'PROCEDURE DIVISION.',
      'FIRST-PARA.',
      '    EXEC SQL COMMIT',
      '    END-EXEC',
      'SECOND-PARA.',
      '    STOP RUN.',
    ])
    expect(got).toContain('paragraph SECOND-PARA 7-8')
  })

  it('keeps a division header after a directive line without a period', () => {
    const got = cobol(['IDENTIFICATION DIVISION.', 'PROGRAM-ID. P.', '>>IF X DEFINED', 'DATA DIVISION.', 'PROCEDURE DIVISION.', 'A-PARA.', '    STOP RUN.'])
    expect(got).toContain('paragraph A-PARA 6-7')
  })

  it('does not turn a name that continues an unfinished sentence into a paragraph', () => {
    const got = cobol(['IDENTIFICATION DIVISION.', 'PROGRAM-ID. P.', 'PROCEDURE DIVISION.', 'A-PARA.', '    MOVE 1 TO', 'TARGET-X.', '    STOP RUN.'])
    expect(got.some((s) => s.includes('TARGET-X'))).toBe(false)
  })
})
