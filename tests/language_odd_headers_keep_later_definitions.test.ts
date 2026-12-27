/** A header the adapter does not recognise must not cost the file every definition after it. FORMAT-DERIVED fixtures: Pascal generic constraint lists (Free Pascal "Generics" and Delphi "Generics with Constraints"), VHDL operator subprograms and package instantiation (IEEE 1076-2008 sections 4.2 and 4.7), SAS DATALINES (SAS "DATALINES Statement"), PHP attributes (PHP Manual "Attributes overview") and PowerShell subexpressions in strings (about_Quoting_Rules). */
import { describe, expect, it } from 'vitest'

import { extractPascal } from '../src/languages/pascal.js'
import { extractPhp } from '../src/languages/php.js'
import { extractPowershell } from '../src/languages/powershell_idx.js'
import { extractSas } from '../src/languages/sas.js'
import { extractVhdl } from '../src/languages/vhdl.js'

type Row = { name: string; lineStart: number; lineEnd: number }

function span(symbols: readonly Row[], name: string): string {
  const s = symbols.find((x) => x.name === name)
  return s === undefined ? `${name}: missing` : `${name}: ${s.lineStart}-${s.lineEnd}`
}

describe('Pascal generic constraints', () => {
  it('keeps the class and every later type when a constraint list holds a semicolon', () => {
    const src = [
      'unit U;',
      'interface',
      'type',
      '  TDict<K: class; V: record> = class(TObject)',
      '  end;',
      '  TAfter = class',
      '  end;',
      'implementation',
      'end.',
    ].join('\n')
    const { symbols } = extractPascal(src, 'u.pas')
    expect(span(symbols, 'TDict')).toBe('TDict: 4-5')
    expect(span(symbols, 'TAfter')).toBe('TAfter: 6-7')
  })
})

describe('VHDL headers', () => {
  it('closes an operator body at its own end, not at the package body end', () => {
    const src = [
      'package body pb is',
      '  function "+" (a, b : t) return t is',
      '  begin',
      '    return a;',
      '  end "+";',
      '  function g return integer is',
      '  begin',
      '    return 1;',
      '  end function g;',
      'end package body pb;',
    ].join('\n')
    const { symbols } = extractVhdl(src, 'a.vhd')
    expect(span(symbols, 'pb')).toBe('pb: 1-10')
    expect(span(symbols, 'g')).toBe('g: 6-9')
  })

  it('opens no frame for a package made from a generic package', () => {
    const src = ['package p is new lib.gen generic map (n => 1);', 'entity e is', 'end entity e;', 'package body q is', 'end package body q;'].join('\n')
    const { symbols } = extractVhdl(src, 'a.vhd')
    expect(span(symbols, 'e')).toBe('e: 2-3')
    expect(span(symbols, 'q')).toBe('q: 4-5')
    expect(symbols.find((s) => s.name === 'p')?.lineEnd ?? 1).toBe(1)
  })
})

describe('SAS inline data', () => {
  it('starts the next step after a datalines block that has no run statement', () => {
    const src = ['data a;', 'input x;', 'datalines;', '1', ';', 'data b;', 'input y;', 'datalines;', '2', ';'].join('\n')
    const { symbols } = extractSas(src, 'a.sas')
    expect(span(symbols, 'b').startsWith('b: 6-')).toBe(true)
    expect(symbols.find((x) => x.name === 'a')!.lineEnd).toBeLessThan(6)
  })
})

describe('PHP declarations', () => {
  it('finds a function with an attribute on the same line, top level and in a class', () => {
    const src = ['<?php', '#[Pure] function topOne(): int { return 1; }', 'class K {', '    #[Pure] public function pureOne(): int { return 1; }', '}'].join('\n')
    const names = extractPhp(src, 'a.php').symbols.map((s) => s.name)
    expect(names).toContain('topOne')
    expect(names).toContain('pureOne')
  })

  it('does not list a function that is only text inside a quoted string of several lines', () => {
    const src = ['<?php', '$s = "hello', 'function toggle() {', 'bye";', 'function real() { return 1; }'].join('\n')
    const names = extractPhp(src, 'a.php').symbols.map((s) => s.name)
    expect(names).not.toContain('toggle')
    expect(names).toContain('real')
  })
})

describe('PowerShell subexpressions in strings', () => {
  it('keeps the function span and later functions when a subexpression holds a quote and a hash', () => {
    const src = [
      'function Get-Tag {',
      '    param($Items)',
      '    $Items | ForEach-Object { "$(($_ -split "#")[1])" }',
      '    return 1',
      '}',
      'function Later {',
      '    return 2',
      '}',
    ].join('\n')
    const { symbols } = extractPowershell(src, 'a.ps1')
    expect(span(symbols, 'Get-Tag')).toBe('Get-Tag: 1-5')
    expect(span(symbols, 'Later')).toBe('Later: 6-8')
  })
})
