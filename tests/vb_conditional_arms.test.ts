import { describe, expect, it } from 'vitest'

import { extractVb } from '../src/languages/vb.js'

// Provenance: HAND-DERIVED. Sources are written from the Visual Basic conditional-compilation grammar (#If ... Then, #ElseIf, #Else, #End If on a line of their own); the expected spans are counted by hand from the arrays below.

function spans(lines: string[]): string[] {
  return extractVb(lines.join('\n'), 'a.vb').symbols.map((s) => `${s.name} ${s.lineStart}-${s.lineEnd}${s.parent === undefined || s.parent === '' ? '' : ` in ${s.parent}`}`)
}

describe('VB routine repeated in both arms of #If', () => {
  it('is listed once, from the first arm, and the routine after it is not nested in it', () => {
    const src = ['#If X Then', 'Sub S(a As Integer)', '#Else', 'Sub S()', '#End If', '  Dim x', 'End Sub', 'Sub T()', 'End Sub']
    expect(spans(src)).toEqual(['S 2-7', 'T 8-9'])
  })

  it('reads an #ElseIf arm the same way', () => {
    const src = ['#If A Then', 'Sub S(a)', '#ElseIf B Then', 'Sub S(a, b)', '#Else', 'Sub S()', '#End If', 'End Sub', 'Sub T()', 'End Sub']
    expect(spans(src)).toEqual(['S 2-8', 'T 9-10'])
  })

  // Nearby shapes that must read as before.
  it('keeps two different routines in the two arms as two routines', () => {
    const src = ['#If X Then', 'Sub A()', 'End Sub', '#Else', 'Sub B()', 'End Sub', '#End If']
    expect(spans(src)).toEqual(['A 2-3', 'B 5-6'])
  })

  it('keeps a routine opened in one arm only, a conditional with no #Else, and a #Region line', () => {
    expect(spans(['#If X Then', 'Sub A()', '#Else', '#End If', 'End Sub', 'Sub B()', 'End Sub'])).toEqual(['A 2-5', 'B 6-7'])
    expect(spans(['#Region "r"', '#If X Then', 'Sub A()', '#End If', 'End Sub', '#End Region', 'Sub B()', 'End Sub'])).toEqual(['A 3-5', 'B 7-8'])
  })

  it('does not read #Else in a comment or string as an arm', () => {
    const src = ['Sub A()', "  ' #Else", '  Dim s = "#Else"', 'End Sub', 'Sub B()', 'End Sub']
    expect(spans(src)).toEqual(['A 1-4', 'B 5-6'])
  })
})
