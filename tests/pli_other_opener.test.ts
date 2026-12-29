/** `OTHER` opens a block like `OTHERWISE`, and a variable named OTHER opens nothing. Provenance, FORMAT-DERIVED: IBM Enterprise PL/I Language Reference, SELECT statement (https://www.ibm.com/docs/SSCH39_1.0.0/com.ibm.ent.pl1.zos.doc/lr/lsh-select.html, read through a web search): "Abbreviation: OTHER for OTHERWISE". The sample files are written for this test and their ranges are counted by hand from the lines. */
import { describe, expect, it } from 'vitest'

import { extractPli } from '../src/languages/pli.js'

function spans(src: string): string[] {
  return extractPli(src, 'a.pli').symbols.map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('PL/I OTHER abbreviation', () => {
  it('keeps the enclosing procedure open past an OTHER DO group', () => {
    const src = [
      ' MAIN: PROC OPTIONS(MAIN);',
      '   DISPATCH: PROC(K);',
      '     SELECT (K);',
      '       WHEN (1) CALL A;',
      '       OTHER DO;',
      '         CALL B;',
      '       END;',
      '     END;',
      '     CALL DONE;',
      '   END DISPATCH;',
      '   A: PROC;',
      '     PUT LIST(\'A\');',
      '   END A;',
      ' END MAIN;',
    ].join('\n')
    expect(spans(src)).toEqual(['procedure:MAIN:1-14', 'procedure:DISPATCH:2-10', 'procedure:A:11-13'])
  })

  it('still reads OTHERWISE DO the same way', () => {
    const src = [
      ' MAIN: PROC OPTIONS(MAIN);',
      '   SELECT (K);',
      '     WHEN (1) CALL A;',
      '     OTHERWISE DO;',
      '       CALL B;',
      '     END;',
      '   END;',
      '   CALL DONE;',
      ' END MAIN;',
    ].join('\n')
    expect(spans(src)).toEqual(['procedure:MAIN:1-9'])
  })

  it('does not read a variable named OTHER as an opener', () => {
    const src = [
      ' MAIN: PROC OPTIONS(MAIN);',
      '   DCL OTHER FIXED BIN(31);',
      '   OTHER = 1;',
      '   IF OTHER = 1 THEN DO;',
      '     CALL B;',
      '   END;',
      '   CALL OTHER;',
      '   CALL DONE;',
      ' END MAIN;',
      ' NEXT: PROC;',
      ' END NEXT;',
    ].join('\n')
    expect(spans(src)).toEqual(['procedure:MAIN:1-9', 'procedure:NEXT:10-11'])
  })
})
