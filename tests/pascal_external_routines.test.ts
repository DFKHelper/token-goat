import { describe, expect, it } from 'vitest'

import { extractPascal } from '../src/languages/pascal.js'

// Provenance: HAND-DERIVED. Sources are written from the Free Pascal and Delphi routine-directive grammar (calling-convention directives such as cdecl, then `external 'lib' name 'sym'`, and `forward`); the expected spans are counted by hand from the arrays below.

function spans(lines: string[]): string[] {
  return extractPascal(lines.join('\n'), 'u.pas').symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('Pascal imported routines', () => {
  it('lists an import after a calling-convention directive as one line and keeps the routines after it', () => {
    const got = spans(['unit U;', 'interface', 'implementation', "function GetTick: UInt64; cdecl external 'c' name 'x';", 'procedure After;', 'begin', 'end;', 'end.'])
    expect(got.slice(1)).toEqual(['function GetTick 4-4', 'procedure After 5-7'])
  })

  it('lists a plain external routine and one whose header wraps onto a second line', () => {
    const got = spans(['program P;', "procedure Ext; external 'lib.dll';", 'function Wrapped(A: Integer)', ": Integer; stdcall; external 'lib.dll' name 'Wrapped';", 'procedure Real;', 'begin', 'end;', 'begin', 'end.'])
    expect(got.slice(1)).toEqual(['procedure Ext 2-2', 'function Wrapped 3-4', 'procedure Real 5-7'])
  })

  it('lists an import declared in a unit interface part', () => {
    const got = spans(['unit U;', 'interface', "function Imp: Integer; cdecl; external 'lib';", 'procedure Plain;', 'implementation', 'procedure Plain;', 'begin', 'end;', 'end.'])
    expect(got.slice(1)).toEqual(['function Imp 3-3', 'procedure Plain 6-8'])
  })

  it('does not list a forward declaration, whose body is listed where it comes', () => {
    const got = spans(['program P;', 'procedure Fwd; forward;', 'procedure Fwd;', 'begin', 'end;', 'begin', 'end.'])
    expect(got.slice(1)).toEqual(['procedure Fwd 3-5'])
  })

  it('still reads the body of a routine that only has directives', () => {
    const got = spans(['unit U;', 'interface', 'implementation', 'procedure P; cdecl; inline;', 'begin', 'end;', 'procedure Q;', 'begin', 'end;', 'end.'])
    expect(got.slice(1)).toEqual(['procedure P 4-6', 'procedure Q 7-9'])
  })

  it('keeps a real routine whose body follows an external one', () => {
    const got = spans(['program P;', "procedure Ext; external 'lib.dll';", 'procedure Real;', 'begin', '  Ext;', 'end;', 'begin', 'end.'])
    expect(got.slice(1)).toEqual(['procedure Ext 2-2', 'procedure Real 3-6'])
  })
})
