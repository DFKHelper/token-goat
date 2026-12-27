/** Small gaps in several adapters, one row each, plus a Nix file past 500 attributes. FORMAT-DERIVED fixtures: OCaml top-level layout (OCaml manual, "Module expressions"), Swift regex literals (SE-0354), VB.NET lambdas and identifiers (VB language spec, "Lambda expressions", "Identifiers"), SQL CREATE INDEX with no name (PostgreSQL CREATE INDEX docs: the name is optional), Pascal member access (Delphi "Records"), Solidity multi-line imports (Solidity docs, "Importing other Source Files"), R assignment across lines (R Language Definition, "Function definitions"), Perl here-documents (perlop, "<<EOF" with a space before a quoted tag). */
import { describe, expect, it } from 'vitest'

import { extractNix } from '../src/languages/nix.js'
import { extractOcaml } from '../src/languages/ocaml.js'
import { extractPascal } from '../src/languages/pascal.js'
import { extractPerl } from '../src/languages/perl.js'
import { extractR } from '../src/languages/r.js'
import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'
import { extractSolidity } from '../src/languages/solidity.js'
import { extractSql } from '../src/languages/sql_idx.js'
import { extractVb } from '../src/languages/vb.js'

type Row = { name: string; lineStart: number; lineEnd: number }

function span(symbols: readonly Row[], name: string): string {
  const s = symbols.find((x) => x.name === name)
  return s === undefined ? `${name}: missing` : `${name}: ${s.lineStart}-${s.lineEnd}`
}

describe('Nix files past 500 attributes', () => {
  it('indexes every attribute of a 620 attribute file', () => {
    const lines = ['{']
    for (let i = 1; i <= 620; i++) lines.push(`  attr${i} = ${i};`)
    lines.push('}')
    const names = extractNix(lines.join('\n'), 'big.nix').map((s) => s.name)
    expect(names.length).toBe(620)
    expect(names).toContain('attr620')
  })
})

describe('OCaml closers in the first column', () => {
  it('keeps a definition whole when a bracket closes in column zero', () => {
    const src = ['let f = [', '  1;', '  2', ']', '', 'let g = 1'].join('\n')
    const symbols = extractOcaml(src, 'a.ml')
    expect(span(symbols, 'f')).toBe('f: 1-5')
    expect(span(symbols, 'g')).toBe('g: 6-6')
  })
})

describe('Swift regex literal holding a quote', () => {
  it('keeps the span of the type that holds it', () => {
    const src = ['struct S {', '    let r = /"/', '    func f() {}', '}', 'func after() {}'].join('\n')
    const symbols = ADAPTER_EXTRACTORS.swift(src, 'a.swift')
    expect(span(symbols, 'S')).toBe('S: 1-4')
    expect(span(symbols, 'after')).toBe('after: 5-5')
  })
})

describe('VB', () => {
  it('keeps a method whole when a lambda argument runs past 50 lines', () => {
    const body = Array.from({ length: 60 }, (_, i) => `            Dim v${i} = ${i}`)
    const src = ['Class C', '    Sub M()', '        Run(Sub()', ...body, '        End Sub)', '    End Sub', '    Sub N()', '    End Sub', 'End Class'].join('\n')
    const symbols = extractVb(src, 'a.vb').symbols
    expect(span(symbols, 'M')).toBe('M: 2-65')
    expect(span(symbols, 'N')).toBe('N: 66-67')
  })

  it('reads a name with accented letters whole', () => {
    const src = ['Class Café', '    Sub Größe()', '    End Sub', 'End Class'].join('\n')
    const names = extractVb(src, 'a.vb').symbols.map((s) => s.name)
    expect(names).toContain('Café')
    expect(names).toContain('Größe')
  })
})

describe('SQL', () => {
  it('reads a name with accented letters whole', () => {
    const names = extractSql('CREATE TABLE café (id int);\nCREATE VIEW vue_é AS SELECT 1;', 'a.sql').map((s) => s.name)
    expect(names).toContain('café')
    expect(names).toContain('vue_é')
  })

  it('lists no symbol named ON for an unnamed index', () => {
    const names = extractSql('CREATE INDEX ON orders (id);', 'a.sql').map((s) => s.name)
    expect(names).not.toContain('ON')
  })
})

describe('Pascal member named End', () => {
  it('does not close the routine at a member access named End', () => {
    const src = ['procedure P;', 'begin', '  Cells[1].End[xlUp] := 1;', 'end;', 'procedure Q;', 'begin', 'end;'].join('\n')
    const { symbols } = extractPascal(src, 'a.pas')
    expect(span(symbols, 'P')).toBe('P: 1-4')
    expect(span(symbols, 'Q')).toBe('Q: 5-7')
  })
})

describe('Solidity multi-line import', () => {
  it('records the target of an import whose braces run over several lines', () => {
    const src = ['import {', '  A,', '  B', '} from "./lib.sol";', 'contract C {}'].join('\n')
    const targets = extractSolidity(src, 'a.sol').imports.map((i) => i.target)
    expect(targets).toContain('./lib.sol')
  })
})

describe('R function word on the next line', () => {
  it('indexes a name assigned on one line and defined on the next', () => {
    const src = ['print.foo <-', '  function(x) {', '    x', '  }', 'bar <- function() 1'].join('\n')
    const { symbols } = extractR(src, 'a.R')
    expect(span(symbols, 'print.foo')).toBe('print.foo: 1-4')
    expect(span(symbols, 'bar')).toBe('bar: 5-5')
  })
})

describe('Perl here-document with a space before the quoted tag', () => {
  it('does not read the body of the here-document as code', () => {
    const src = ['sub a {', '    print << "EOT";', 'sub fake {', 'EOT', '}', 'sub b { 1 }'].join('\n')
    const names = extractPerl(src, 'a.pl').symbols.map((s) => s.name)
    expect(names).not.toContain('fake')
    expect(names).toContain('b')
  })
})
