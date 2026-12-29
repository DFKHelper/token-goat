/** COBOL: a level number followed by a clause word is an unnamed item, and a jump listing several targets before DEPENDING ON references each. Provenance: HAND-DERIVED from IBM Enterprise COBOL for z/OS data description entry (https://www.ibm.com/docs/en/cobol-zos/6.4.0?topic=entry-data-description) where the data-name is optional and the clauses are reserved words, and the GO TO statement format (https://www.ibm.com/docs/en/cobol-zos/6.4.0?topic=statements-go). */
import { describe, expect, it } from 'vitest'

import { extractCobol } from '../src/languages/cobol.js'

const FREE = ['>>SOURCE FORMAT IS FREE', 'identification division.', 'program-id. demo.']

function dataNames(lines: string[]): string[] {
  const src = [...FREE, 'data division.', 'working-storage section.', ...lines, 'procedure division.', 'main-para.', '    stop run.'].join('\n')
  return extractCobol(src, 'demo.cbl').symbols.filter((s) => s.kind === 'variable').map((s) => s.name)
}

function jumpRefs(lines: string[]): string[] {
  const src = [...FREE, 'procedure division.', 'main-para.', ...lines, '    stop run.'].join('\n')
  return extractCobol(src, 'demo.cbl').refs.map((r) => r.name)
}

describe('COBOL level number followed by a clause word', () => {
  it('is an unnamed item, like FILLER', () => {
    expect(dataNames(['01 GROUP-A.', '   05 PIC X(10).', '   05 PICTURE 9(4).', '   05 USAGE COMP-5.', '   05 VALUE SPACES PIC X.', '   05 OCCURS 3 TIMES PIC X.', '   05 REDEFINES GROUP-A PIC X.', '   05 REAL-ONE PIC X.'])).toEqual(['GROUP-A', 'REAL-ONE'])
  })

  it('is case-insensitive', () => {
    expect(dataNames(['01 grp.', '   05 pic x.', '   05 filler pic x.', '   05 real pic x.'])).toEqual(['grp', 'real'])
  })

  it('keeps an item whose real name only starts with, or contains, a clause word', () => {
    expect(dataNames(['01 VALUE-DATE PIC X(8).', '01 PIC-FIELD PIC 9.', '01 OCCURS-COUNT PIC 9.', '01 USAGE-FLAG PIC X.', '01 COMP-TOTAL PIC 9.', '01 MY-VALUE PIC 9.'])).toEqual(['VALUE-DATE', 'PIC-FIELD', 'OCCURS-COUNT', 'USAGE-FLAG', 'COMP-TOTAL', 'MY-VALUE'])
  })

  it('does not nest the next named item under an unnamed one', () => {
    const src = [...FREE, 'data division.', 'working-storage section.', '01 TOP.', '   05 PIC X.', '   05 NEXT-ONE PIC X.', 'procedure division.', 'main-para.', '    stop run.'].join('\n')
    const next = extractCobol(src, 'demo.cbl').symbols.find((s) => s.name === 'NEXT-ONE')
    expect(next?.parent).toBe('TOP')
  })
})

describe('COBOL GO TO with several targets', () => {
  it('references every target before DEPENDING ON', () => {
    expect(jumpRefs(['    go to p-a p-b p-c depending on idx.'])).toEqual(['p-a', 'p-b', 'p-c'])
  })

  it('references every target when the list is split across spaces and the keyword is GO without TO', () => {
    expect(jumpRefs(['    GO P-A   P-B DEPENDING ON IDX.'])).toEqual(['P-A', 'P-B'])
  })

  it('keeps the single-target forms', () => {
    expect(jumpRefs(['    go to p-a.'])).toEqual(['p-a'])
    expect(jumpRefs(['    go to p-a depending on idx.'])).toEqual(['p-a'])
  })

  it('takes no word after a plain target as a second one', () => {
    expect(jumpRefs(['    go to p-a. move x to y.'])).toEqual(['p-a'])
    expect(jumpRefs(['    go to p-a else-word.'])).toEqual(['p-a'])
  })
})
