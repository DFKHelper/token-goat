/** Unit tests for the COBOL and Natural regex adapters: fixed and free COBOL reference format, nested programs, Area A paragraphs, data items, copybooks, and Natural objects, inline subroutines, DEFINE DATA fields, line-numbered sources, and the refs and imports each emits. Strings and comments must produce nothing. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { extractCobol } from '../src/languages/cobol.js'
import { extractNatural } from '../src/languages/natural.js'
import { expectFast, LINE_50K } from './helpers/pathological_scan.js'
import { detectLanguage } from '../src/parser_types.js'

const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures', 'language_adapter_symbols')

type Extracted = ReturnType<typeof extractCobol>

function shape(r: Extracted): string[] {
  return r.symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd} ${s.parent}`.trimEnd())
}


describe('COBOL adapter', () => {
  it('reads a very large copybook instead of throwing out of the extractor', () => {
    // HAND-DERIVED: a copybook with no division header is a fragment; scanning its levels must not materialize an uncapped list before the symbol limit is applied.
    const lines: string[] = []
    for (let i = 0; i < 150_000; i++) lines.push(`       05 FIELD-${i} PIC X.`)
    const r = extractCobol(lines.join('\n'), 'BIG.cpy')
    expect(r.symbols.length).toBeGreaterThan(0)
  })

  it('scans a pathological 50 KB single line quickly', () => {
    // HAND-DERIVED: one very long declaration-shaped line that never terminates, the same backstop shape the other adapter suites use.
    expectFast(() => extractCobol(`       01 ${'A'.repeat(LINE_50K)}`, 'p.cbl'), 'cobol')
  })

  it('reads the fixed-format fixture: program, file description, records, paragraphs, with exact spans', () => {
    const r = extractCobol(fs.readFileSync(path.join(FIXTURES, 'Sample.cbl'), 'utf8'), 'Sample.CBL')
    expect(shape(r)).toEqual([
      'program PAYROLL 2-27',
      'file EMP-FILE 7-10 PAYROLL',
      'variable EMP-REC 8-10 EMP-FILE',
      'variable EMP-ID 9-9 EMP-REC',
      'variable EMP-PAY 10-10 EMP-REC',
      'variable WS-TOTAL 12-12 PAYROLL',
      'variable WS-COUNT 13-13 PAYROLL',
      'paragraph MAIN-PARA 17-21 PAYROLL',
      'paragraph CALC-PARA 22-24 PAYROLL',
      'paragraph CALC-EXIT 25-26 PAYROLL',
    ])
    expect(r.refs.map((x) => `${x.name}@${x.line}`)).toEqual(['CALC-PARA@18', 'CALC-EXIT@18', 'TAXCALC@19'])
    expect(r.imports.map((i) => i.target)).toEqual(['PAYCONST'])
  })

  it('never reads a keyword inside a string literal as a reference', () => {
    const r = extractCobol(fs.readFileSync(path.join(FIXTURES, 'Sample.cbl'), 'utf8'), 'Sample.cbl')
    expect(r.refs.map((x) => x.name)).not.toContain('NOT-A-PARA')
  })

  it('skips comment, page-eject, debugging and Area B lines, and ignores the sequence area past column 72', () => {
    // HAND-DERIVED from the indicator-area rules at https://www.ibm.com/docs/en/cobol-zos/6.4.0?topic=format-indicator-area.
    const src = [
      '000100 PROCEDURE DIVISION.',
      '000200*BOGUS-COMMENT.',
      '000300/PAGE-EJECT.',
      '000400DDEBUG-PARA.',
      '000500 REAL-PARA.                                                       SEQ00001',
      '000600     NOT-AREA-A.',
      '000700     GO TO REAL-PARA.',
      '000800 EXIT-PARA.',
      '000900     EXIT.',
    ].join('\n')
    const r = extractCobol(src, 'rules.cbl')
    expect(shape(r)).toEqual(['paragraph REAL-PARA 5-7', 'paragraph EXIT-PARA 8-9'])
    expect(r.refs.map((x) => `${x.name}@${x.line}:${x.col}`)).toEqual(['REAL-PARA@7:11'])
  })

  it('reads free format in any case, nests a contained program under its parent, and never takes EXIT for a paragraph', () => {
    // HAND-DERIVED: ISO free-format directive and `*>` comments; END PROGRAM per https://www.ibm.com/docs/en/cobol-zos/6.4.0?topic=programs-conventions-program-names.
    const src = [
      '>>SOURCE FORMAT IS FREE',
      'identification division.',
      'program-id. outer.',
      'procedure division.',
      'main-para. *> the entry',
      '    perform inner-para 3 times',
      '    call "SUBPGM"',
      '    stop run.',
      'inner-para.',
      '    exit.',
      'identification division.',
      'program-id. inner.',
      'procedure division.',
      'only-para.',
      '    goback.',
      'end program inner.',
      'end program outer.',
    ].join('\n')
    const r = extractCobol(src, 'free.cob')
    expect(shape(r)).toEqual([
      'program outer 2-17',
      'paragraph main-para 5-8 outer',
      'paragraph inner-para 9-10 outer',
      'program inner 11-16 outer',
      'paragraph only-para 14-15 inner',
    ])
    expect(r.refs.map((x) => x.name)).toEqual(['inner-para', 'SUBPGM'])
  })

  it('reads nested data items and 88-level conditions after leading comments in a copybook', () => {
    const r = extractCobol([
      '*> Customer copybook',
      '',
      '01 CUST-REC.',
      '  05 CUST-ID PIC 9(5).',
      '  05 CUST-STATUS PIC X.',
      '    88 CUST-ACTIVE VALUE "A".',
      '    88 CUST-INACTIVE VALUE "I".',
      '01 CUST-ADDR.',
      '  05 STREET PIC X(30).',
    ].join('\n'), 'CUST.cpy')
    expect(shape(r)).toEqual([
      'variable CUST-REC 3-7',
      'variable CUST-ID 4-4 CUST-REC',
      'variable CUST-STATUS 5-7 CUST-REC',
      'condition CUST-ACTIVE 6-6 CUST-STATUS',
      'condition CUST-INACTIVE 7-7 CUST-STATUS',
      'variable CUST-ADDR 8-9',
      'variable STREET 9-9 CUST-ADDR',
    ])
  })

  it('closes 88-level conditions before level-66 and level-78 entries', () => {
    const r = extractCobol([
      '*> Data item boundary test',
      '01 CUST-REC.',
      '  05 CUST-STATUS PIC X.',
      '    88 CUST-ACTIVE VALUE "A".',
      '  66 CUST-STATUS-ALIAS RENAMES CUST-STATUS.',
      '  78 CUST-UNKNOWN VALUE 1.',
      '  05 CUST-NEXT PIC X.',
    ].join('\n'), 'CUST.cpy')

    expect(shape(r)).toContain('condition CUST-ACTIVE 4-4 CUST-STATUS')
  })

  it('attaches leading comments to programs, sections, paragraphs and copybook records', () => {
    const src = [
      '000100* Payroll program',
      '000200 IDENTIFICATION DIVISION.',
      '000300 PROGRAM-ID. PAYROLL.',
      '000400 PROCEDURE DIVISION.',
      '000500* Main section',
      '000600 MAIN-SECTION SECTION.',
      '000700* Main paragraph',
      '000800 MAIN-PARA.',
      '000900 GOBACK.',
      '001000 END PROGRAM PAYROLL.',
    ].join('\n')
    const r = extractCobol(src, 'PAYROLL.COB')
    expect(shape(r)).toEqual([
      'program PAYROLL 2-10',
      'section MAIN-SECTION 6-9 PAYROLL',
      'paragraph MAIN-PARA 8-9 MAIN-SECTION',
    ])
    expect(r.symbols.map(({ kind, name, docstring }) => [kind, name, docstring])).toEqual([
      ['program', 'PAYROLL', 'Payroll program'],
      ['section', 'MAIN-SECTION', 'Main section'],
      ['paragraph', 'MAIN-PARA', 'Main paragraph'],
    ])

    for (const extension of ['COP', 'CPB']) {
      const copybook = extractCobol(['*> Customer copybook', '01 CUSTOMER-REC.', ' 05 CUSTOMER-ID PIC X(8).'].join('\n'), `CUST.${extension}`)
      expect(copybook.symbols.map(({ name, docstring }) => [name, docstring])).toEqual([
        ['CUSTOMER-REC', 'Customer copybook'],
        ['CUSTOMER-ID', ''],
      ])
    }
  })

  it('indexes literal, identifier and embedded SQL CALL references', () => {
    const src = [
      '>>SOURCE FORMAT IS FREE',
      'identification division.',
      'program-id. REFTEST.',
      'procedure division.',
      'MAIN-PARA.',
      '  CALL "STATIC-PGM".',
      '  CALL WS-PROGRAM.',
      '  EXEC SQL',
      '    CALL SQL-PROCEDURE(:WS-ARG)',
      '  END-EXEC.',
      '  *> CALL COMMENT-PGM',
      '  DISPLAY "CALL STRING-PGM".',
      '  GOBACK.',
    ].join('\n')
    const r = extractCobol(src, 'refs.cbl')
    expect(r.refs.map((ref) => `${ref.name}@${ref.line}`)).toEqual([
      'STATIC-PGM@6',
      'WS-PROGRAM@7',
      'SQL-PROCEDURE@9',
    ])
  })

  it('maps every COBOL extension, in any case, to cobol', () => {
    for (const p of ['src/PAY.cbl', 'src/PAY.CBL', 'lib/X.cob', 'copy/CUST.cpy', 'copy/CUST.cop', 'copy/CUST.cpb', 'a/B.COBOL']) expect(detectLanguage(p), p).toBe('cobol')
  })
})

describe('Natural adapter', () => {
  it('reads the fixture: the object, DEFINE DATA, level-1 fields and views, and an inline subroutine', () => {
    const r = extractNatural(fs.readFileSync(path.join(FIXTURES, 'Sample.nsp'), 'utf8'), 'lib/Sample.NSP')
    expect(shape(r)).toEqual([
      'program Sample 2-20',
      'data DEFINE DATA 2-9 Sample',
      'variable #COUNTER 5-5 Sample',
      'view EMP 6-8 Sample',
      'subroutine ADD-ONE 17-19 Sample',
    ])
    expect(r.refs.map((x) => x.name)).toEqual(['ADD-ONE', 'CALCSUB', 'REPORTP'])
    expect(r.imports.map((i) => i.target)).toEqual(['EMPLDA', 'COPYCC'])
  })

  it('strips four-digit line numbers and reads lowercase keywords', () => {
    const src = ['0010 * header', '0020 define data local', '0030 1 #x (a10)', '0040 end-define', '0050 perform sub-a', '0060 define subroutine sub-a', '0070   callnat "SUBN" #x', '0080 end-subroutine', '0090 end'].join('\n')
    const r = extractNatural(src, 'prog.nsp')
    expect(shape(r)).toEqual(['program prog 2-9', 'data DEFINE DATA 2-4 prog', 'variable #x 3-3 prog', 'subroutine sub-a 6-8 prog'])
    expect(r.refs.map((x) => `${x.name}@${x.line}:${x.col}`)).toEqual(['sub-a@5:5', 'SUBN@7:7'])
  })

  it('reads a local data area as its level-1 fields', () => {
    const r = extractNatural(['* LDA', '1 #A (A10)', '  2 #B (N5)', '1 #C (L)'].join('\n'), 'MYLDA.NSL')
    expect(shape(r)).toEqual(['data_area MYLDA 2-4', 'variable #A 2-3 MYLDA', 'variable #C 4-4 MYLDA'])
  })

  it('reads nothing out of comments or string literals', () => {
    const src = ['* PERFORM FAKE', '** DEFINE SUBROUTINE GHOST', "/* CALLNAT 'NOPE'", "WRITE 'PERFORM NOT-A-SUB' /* FETCH 'X'"].join('\n')
    const r = extractNatural(src, 'c.nsp')
    expect(r.refs).toEqual([])
    expect(shape(r)).toEqual(['program c 4-4'])
  })

  // HAND-DERIVED from the Natural statement reference: DEFINE DATA ends at the END-DEFINE keyword wherever it stands on its line.
  it('ends the data block at an END-DEFINE that follows other code on the DEFINE DATA line', () => {
    const src = ['DEFINE DATA LOCAL 1 #I (I4) END-DEFINE', 'DEFINE SUBROUTINE S1', 'END-SUBROUTINE'].join('\n')
    expect(shape(extractNatural(src, 'p.nsp'))).toEqual(['program p 1-3', 'data DEFINE DATA 1-1 p', 'subroutine S1 2-3 p'])
  })

  it('ends the data block at an END-DEFINE that follows a field on its own line, and keeps that field', () => {
    const src = ['DEFINE DATA LOCAL', '1 #A (A5)', '1 #B (I4) END-DEFINE', 'DEFINE SUBROUTINE S1', 'END-SUBROUTINE'].join('\n')
    expect(shape(extractNatural(src, 'p.nsp'))).toEqual([
      'program p 1-5',
      'data DEFINE DATA 1-3 p',
      'variable #A 2-2 p',
      'variable #B 3-3 p',
      'subroutine S1 4-5 p',
    ])
  })

  it('keeps the data block open for a field whose name contains END-DEFINE and for the word in a comment', () => {
    const src = ['DEFINE DATA LOCAL', '1 #END-DEFINE-FLAG (L) /* END-DEFINE', '1 #N (A5)', 'END-DEFINE', 'DEFINE SUBROUTINE S1', 'END-SUBROUTINE'].join('\n')
    expect(shape(extractNatural(src, 'p.nsp'))).toEqual([
      'program p 1-6',
      'data DEFINE DATA 1-4 p',
      'variable #END-DEFINE-FLAG 2-2 p',
      'variable #N 3-3 p',
      'subroutine S1 5-6 p',
    ])
  })

  it('scans a pathological 50 KB single line quickly', () => {
    // HAND-DERIVED: one very long declaration-shaped line that never terminates, the same backstop shape the other adapter suites use.
    expectFast(() => extractNatural(`DEFINE SUBROUTINE ${'A'.repeat(LINE_50K)}`, 'p.nsp'), 'natural')
  })

  it('maps every Natural source extension, in any case, and leaves maps and DDMs unmapped', () => {
    for (const p of ['a.nsp', 'A.NSN', 'a.nss', 'a.nsa', 'a.nsl', 'a.nsg', 'a.nsc', 'a.nsh']) expect(detectLanguage(p), p).toBe('natural')
    for (const p of ['a.nsm', 'a.NSD']) expect(detectLanguage(p), p).toBe('unknown')
  })
})
