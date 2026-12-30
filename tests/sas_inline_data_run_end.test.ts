/** Inline data (`datalines;`) that ends at a `run;` line leaves that `run;` to close the step, so the data step spans through it. Provenance, FORMAT-DERIVED: SAS documentation, DATALINES statement ("the semicolon ends the data lines", https://documentation.sas.com/doc/en/pgmsascdc/9.4_3.5/lestmtsref/p0ec3n3r3uoyh0n10pnqnf5ed9ay.htm, read through a web search) and the RUN statement ending a step. The sources are written for this test and the ranges are counted by hand from the lines. */
import { describe, expect, it } from 'vitest'

import { ADAPTER_EXTRACTORS } from '../src/languages/registry.js'

function spans(src: string): string[] {
  return ADAPTER_EXTRACTORS.sas(src, 'a.sas').map((s) => `${s.kind}:${s.name}:${s.lineStart}-${s.lineEnd}`)
}

describe('SAS inline data ended by run', () => {
  it('spans the data step through the run line that ends its inline data', () => {
    const src = ['data a;', '  input x y;', '  datalines;', '1 2', '3 4', 'run;', '', 'proc print data=a;', 'run;', '', 'data b;', '  set a;', 'run;'].join('\n')
    expect(spans(src)).toEqual(['data_step:a:1-6', 'data_step:b:11-13'])
  })

  it('still ends the data at a line that holds only a semicolon', () => {
    const src = ['data a;', '  input x;', '  datalines;', '1', '2', ';', 'run;', '', 'data b;', '  set a;', 'run;'].join('\n')
    expect(spans(src)).toEqual(['data_step:a:1-7', 'data_step:b:9-11'])
  })

  it('keeps a data row that merely starts with the word run inside the data', () => {
    const src = ['data a;', '  input w $;', '  datalines;', 'run', 'walk', ';', 'run;', '', 'data b;', '  set a;', 'run;'].join('\n')
    expect(spans(src)).toEqual(['data_step:a:1-7', 'data_step:b:9-11'])
  })
})
