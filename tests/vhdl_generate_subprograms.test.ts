/** A subprogram declared first in a generate statement is listed, a generate statement with none keeps its result, and deciding what precedes `process`, `block` and `body` is bounded work. HAND-DERIVED fixtures: small files written for this test from IEEE Std 1076-2008, clause 11.8 (generate statement: `generate [block_declarative_part begin] concurrent statements end generate`, whose declarative items include subprogram bodies); the expected ranges are counted by hand from the sample lines. The work count is the number of characters `String.prototype.slice` hands back while one file is split, measured at two sizes, so no clock is involved. */
import { describe, expect, it } from 'vitest'

import { extractVhdl } from '../src/languages/vhdl.js'

function spans(src: string): string[] {
  return extractVhdl(src, 'a.vhd').symbols.map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('VHDL subprograms declared in a generate statement', () => {
  it('lists a function written directly after generate, with its own range', () => {
    const src = [
      'architecture rtl of e is',
      'begin',
      '  g1 : for i in 0 to 3 generate',
      '    function twice(x : integer) return integer is',
      '    begin',
      '      return x * 2;',
      '    end function twice;',
      '  begin',
      '    q(i) <= d(i);',
      '  end generate g1;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(src)).toEqual(['architecture:rtl:1-11', 'function:twice:4-7'])
  })

  it('lists a procedure after the generate of an if-generate', () => {
    const src = [
      'architecture rtl of e is',
      'begin',
      '  g2 : if use_fifo generate',
      '    procedure push is',
      '    begin',
      '      null;',
      '    end procedure push;',
      '  begin',
      '    null;',
      '  end generate g2;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(src)).toEqual(['architecture:rtl:1-11', 'procedure:push:4-7'])
  })

  it('keeps a generate that follows a declaration, and one with no subprogram', () => {
    const withSignal = [
      'architecture rtl of e is',
      'begin',
      '  g3 : for i in 0 to 1 generate',
      '    signal s : bit;',
      '    function f return integer is',
      '    begin',
      '      return 1;',
      '    end function f;',
      '  begin',
      '    s <= \'1\';',
      '  end generate g3;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(withSignal)).toEqual(['architecture:rtl:1-12', 'function:f:5-8'])
    const plain = [
      'architecture rtl of e is',
      'begin',
      '  g4 : for i in 0 to 1 generate',
      '    u : entity work.cell port map (a => i);',
      '  end generate g4;',
      '  q <= d;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(plain)).toEqual(['architecture:rtl:1-7'])
  })
})

function sliceWork(src: string): number {
  const original = String.prototype.slice
  let total = 0
  String.prototype.slice = function (this: string, ...args: [number?, number?]): string {
    const out = original.apply(this, args)
    total += out.length
    return out
  }
  try {
    extractVhdl(src, 'a.vhd')
  } finally {
    String.prototype.slice = original
  }
  return total
}

describe('VHDL scope-opener prefix work is bounded', () => {
  it.each([
    ['process', (n: number) => `architecture a of e is\nbegin\n${' '.repeat(n)}x ${'process '.repeat(n / 16)};`],
    ['block', (n: number) => `architecture a of e is\nbegin\n${' '.repeat(n)}x ${'block '.repeat(n / 12)};`],
    ['body', (n: number) => `architecture a of e is\nbegin\n${' '.repeat(n)}x ${'body '.repeat(n / 10)};`],
    ['is', (n: number) => `architecture a of e is\nbegin\n${' '.repeat(n)}x ${'is '.repeat(n / 6)};`],
  ])('a statement full of %s words does about double the work at double the size', (_name, make) => {
    const small = sliceWork(make(20000))
    const large = sliceWork(make(40000))
    expect(large / small).toBeLessThan(2.6)
  })
})
