/** A subprogram declared first in a process, a block or a protected body is listed with its own range, and its `end` does not close the architecture. HAND-DERIVED fixtures: small files written for this test from IEEE Std 1076-2008, clause 11.3 (process statement: `process [(sensitivity_list)] [is] process_declarative_part`, whose declarative items include subprogram bodies), clause 11.2 (block statement: `block [(guard)] [is] block_declarative_part`) and clause 5.6.3 (protected type body: `protected body` followed by declarative items); the expected ranges are counted by hand from the sample lines. */
import { describe, expect, it } from 'vitest'

import { extractVhdl } from '../src/languages/vhdl.js'

function spans(src: string): string[] {
  return extractVhdl(src, 'a.vhd').symbols.map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('VHDL subprograms declared first in a scope', () => {
  it('lists a procedure first in a process and a function first in a block', () => {
    const src = [
      'library ieee;',
      'entity e is',
      'end entity e;',
      'architecture rtl of e is',
      'begin',
      '  p1 : process (clk) is',
      '    procedure bump(signal s : inout integer) is',
      '    begin',
      '      s <= s + 1;',
      '    end procedure bump;',
      '  begin',
      '    wait;',
      '  end process p1;',
      '  b1 : block is',
      '    function twice(x : integer) return integer is',
      '    begin',
      '      return x * 2;',
      '    end function twice;',
      '  begin',
      '    null;',
      '  end block b1;',
      '  p2 : process is',
      '    impure function next_id return integer is',
      '    begin',
      '      return 1;',
      '    end function next_id;',
      '  begin',
      '    wait;',
      '  end process p2;',
      '  b2 : block',
      '    procedure zap is',
      '    begin',
      '      null;',
      '    end procedure zap;',
      '  begin',
      '    null;',
      '  end block b2;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(src)).toEqual([
      'entity:e:2-3',
      'architecture:rtl:4-38',
      'procedure:bump:7-10',
      'function:twice:15-18',
      'function:next_id:23-26',
      'procedure:zap:31-34',
    ])
  })

  it('lists a procedure first in a protected body', () => {
    const src = [
      'package body pb is',
      '  type shared_t is protected body',
      '    procedure inc is',
      '    begin',
      '      null;',
      '    end procedure inc;',
      '  end protected body shared_t;',
      'end package body pb;',
    ].join('\n')
    expect(spans(src)).toEqual(['package body:pb:1-8', 'procedure:inc:3-6'])
  })

  it('leaves processes, blocks and a protected type without a subprogram as they were', () => {
    const src = [
      'architecture rtl of e is',
      '  type shared_t is protected',
      '    procedure inc;',
      '  end protected shared_t;',
      'begin',
      '  p1 : process (clk) is',
      '    variable v : integer;',
      '    procedure bump is',
      '    begin',
      '      null;',
      '    end procedure bump;',
      '  begin',
      '    wait;',
      '  end process p1;',
      '  p2 : process (clk)',
      '  begin',
      '    wait;',
      '  end process p2;',
      '  b1 : block',
      '  begin',
      '    null;',
      '  end block b1;',
      'end architecture rtl;',
    ].join('\n')
    expect(spans(src)).toEqual(['architecture:rtl:1-23', 'procedure:bump:8-11'])
  })
})
