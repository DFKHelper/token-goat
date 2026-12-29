import { describe, expect, it } from 'vitest'

import { extractAbl } from '../src/languages/abl.js'

// Provenance: HAND-DERIVED. Sources are written from the Progress OpenEdge preprocessor grammar (&IF ... &THEN, &ELSEIF, &ELSE, &ENDIF on a line of their own); the expected spans are counted by hand from the arrays below.

function spans(lines: string[]): string[] {
  return extractAbl(lines.join('\n'), 'a.p').symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}`)
}

describe('ABL routine ends at its own end when both arms of an &IF open it', () => {
  it('lists the routine once, closed by the one END, and keeps the routine after it', () => {
    const src = ['&IF DEFINED(X) &THEN', 'PROCEDURE p1:', '&ELSE', 'PROCEDURE p1 :', '&ENDIF', '  DISPLAY 1.', 'END PROCEDURE.', 'PROCEDURE p2:', 'END PROCEDURE.']
    expect(spans(src)).toEqual(['procedure p1 2-7', 'procedure p2 8-9'])
  })

  it('reads an &ELSEIF arm the same way', () => {
    const src = ['&IF A &THEN', 'PROCEDURE p1:', '&ELSEIF B &THEN', 'PROCEDURE p1:', '&ELSE', 'PROCEDURE p1:', '&ENDIF', 'END PROCEDURE.', 'PROCEDURE p2:', 'END PROCEDURE.']
    expect(spans(src)).toEqual(['procedure p1 2-8', 'procedure p2 9-10'])
  })

  it('takes a repeated block header, not only a routine, for the same block', () => {
    const src = ['PROCEDURE p1:', '&IF A &THEN', '  DO:', '&ELSE', '  DO:', '&ENDIF', '    x = 1.', '  END.', 'END PROCEDURE.', 'PROCEDURE p2:', 'END PROCEDURE.']
    expect(spans(src)).toEqual(['procedure p1 1-9', 'procedure p2 10-11'])
  })

  // Nearby shapes that must read as before.
  it('keeps two different routines in the two arms as two routines', () => {
    const src = ['&IF A &THEN', 'PROCEDURE a:', 'END PROCEDURE.', '&ELSE', 'PROCEDURE b:', 'END PROCEDURE.', '&ENDIF']
    expect(spans(src)).toEqual(['procedure a 2-3', 'procedure b 5-6'])
  })

  it('keeps a routine opened in one arm only, and a conditional with no &ELSE', () => {
    expect(spans(['&IF A &THEN', 'PROCEDURE a:', '&ELSE', '&ENDIF', 'END PROCEDURE.', 'PROCEDURE b:', 'END PROCEDURE.'])).toEqual(['procedure a 2-5', 'procedure b 6-7'])
    expect(spans(['&IF A &THEN', 'PROCEDURE a:', '&ENDIF', 'END PROCEDURE.', 'PROCEDURE b:', 'END PROCEDURE.'])).toEqual(['procedure a 2-4', 'procedure b 5-6'])
  })

  it('does not read &ELSE in a comment or string, or a &GLOBAL-DEFINE, as an arm', () => {
    const src = ['&GLOBAL-DEFINE X 1', 'PROCEDURE a:', '  /* &ELSE */', '  DISPLAY "&ELSE".', 'END PROCEDURE.', 'PROCEDURE b:', 'END PROCEDURE.']
    expect(spans(src)).toEqual(['procedure a 2-5', 'procedure b 6-7'])
  })

  it('searches held arms in bounded work and does not throw on a very long arm', () => {
    const n = 100000
    const arm = (tag: string): string[] => Array.from({ length: n }, (_, k) => `PROCEDURE ${tag}${k}:`)
    const src = ['&IF A &THEN', ...arm('a'), '&ELSE', ...arm('b'), '&ENDIF']
    const out = extractAbl(src.join('\n'), 'a.p')
    // The parser caps the symbols it keeps per file, so the row asserts the pass completes and lists some.
    expect(out.symbols.length).toBeGreaterThan(0)
  })
})
