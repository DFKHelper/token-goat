import { describe, expect, it } from 'vitest'

import { extractPascal } from '../src/languages/pascal.js'

// Provenance: HAND-DERIVED. Sources are written from the Free Pascal and Delphi conditional-compilation grammar ({$IFDEF}, {$IFNDEF}, {$IF}, {$ELSEIF}, {$ELSE}, {$ENDIF}, also in the (*$ ... *) form); the expected spans are counted by hand from the arrays below.

function spans(src: string): string[] {
  return extractPascal(src, 'u.pas').symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

/** A unit with one routine whose body is `bodyLines` and a routine after it, so a swallowed neighbour shows. */
function unit(bodyLines: string[]): { src: string; first: string; second: string } {
  const head = ['unit U;', 'interface', 'implementation', 'function First: Integer;', 'begin']
  const tail = ['end;', 'function Second: Integer;', 'begin', 'end;', 'end.']
  const lines = [...head, ...bodyLines, ...tail]
  const firstEnd = head.length + bodyLines.length + 1
  return {
    src: lines.join('\n'),
    first: `function First 4-${firstEnd}`,
    second: `function Second ${firstEnd + 1}-${firstEnd + 3}`,
  }
}

describe('Pascal routine ends at its own end in both arms of a conditional directive', () => {
  const arms: Array<[string, string[]]> = [
    ['{$IFDEF}', ['  {$IFDEF A}', '  if a then begin', '  {$ELSE}', '  if b then begin', '  {$ENDIF}', '    Result := 1;', '  end;']],
    ['{$IFNDEF}', ['  {$IFNDEF A}', '  if a then begin', '  {$ELSE}', '  if b then begin', '  {$ENDIF}', '    Result := 1;', '  end;']],
    ['{$IF}', ['  {$IF Defined(A)}', '  if a then begin', '  {$ELSE}', '  if b then begin', '  {$IFEND}', '    Result := 1;', '  end;']],
    ['{$ELSEIF}', ['  {$IF Defined(A)}', '  if a then begin', '  {$ELSEIF Defined(B)}', '  if b then begin', '  {$ELSE}', '  if c then begin', '  {$ENDIF}', '    Result := 1;', '  end;']],
    ['(*$ form', ['  (*$IFDEF A*)', '  if a then begin', '  (*$ELSE*)', '  if b then begin', '  (*$ENDIF*)', '    Result := 1;', '  end;']],
    ['nested', ['  {$IFDEF A}', '  {$IFDEF B}', '  if a then begin', '  {$ELSE}', '  if b then begin', '  {$ENDIF}', '  {$ELSE}', '  if c then begin', '  {$ENDIF}', '    Result := 1;', '  end;']],
    ['opening directive that never closes', ['  {$IFDEF A}', '  if a then begin', '  {$ELSE}', '  if b then begin', '    Result := 1;', '  end;']],
  ]
  for (const [label, body] of arms) {
    it(`keeps the next routine out of the first: ${label}`, () => {
      const u = unit(body)
      expect(spans(u.src)).toEqual([expect.stringMatching(/^unit U /), u.first, u.second])
    })
  }

  it('does not let a conditional that only wraps whole statements change the depth', () => {
    const u = unit(['  {$IFDEF A}', '  Result := 1;', '  {$ELSE}', '  Result := 2;', '  {$ENDIF}'])
    expect(spans(u.src).slice(1)).toEqual([u.first, u.second])
  })

  it('ignores a plain switch, a comment that names a directive and a directive inside a string', () => {
    const u = unit(['  {$R+}', '  // {$ELSE} stays a line comment', '  { a note on $IFDEF and $ELSE }', "  if a then begin Result := 1; end;", "  Writeln('{$ELSE}');", '  {$IFDEF A}', '  if a then begin', "  Writeln('{$ELSE}');", '  end;', '  {$ENDIF}'])
    expect(spans(u.src).slice(1)).toEqual([u.first, u.second])
  })

  it('does not close a block at an assembler label named end', () => {
    const src = ['unit U;', 'interface', 'implementation', 'procedure Spin;', 'begin', '  asm', '    jmp @@end', '  @@end:', '  end;', 'end;', 'procedure Later;', 'begin', 'end;', 'end.'].join('\n')
    expect(spans(src).slice(1)).toEqual(['procedure Spin 4-10', 'procedure Later 11-13'])
  })
})

describe('Pascal routine whose conditional opens before its begin', () => {
  it('ends at its own end when each arm carries its own begin, and keeps the next routine', () => {
    const src = ['unit U;', 'interface', 'implementation', 'procedure A;', '{$IFDEF X}', 'var i: Integer;', 'begin', '{$ELSE}', 'var j: Integer;', 'begin', '{$ENDIF}', '  Foo;', 'end;', 'procedure B;', 'begin', 'end;', 'end.']
    expect(spans(src.join('\n'))).toEqual(['unit U 1-17', 'procedure A 4-13', 'procedure B 14-16'])
  })
})
