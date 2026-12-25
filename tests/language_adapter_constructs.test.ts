import { describe, expect, it } from 'vitest'
import { extractFortran } from '../src/languages/fortran.js'
import { extractMakefile } from '../src/languages/makefile_idx.js'
import { extractPerl } from '../src/languages/perl.js'

// Each sample is HAND-DERIVED from the syntax named in its provenance line, written from that syntax and not from the extractor's output. Assertions pin name, first line and last line of the symbol that follows the odd construct.
const span = (symbols: { name: string; lineStart: number; lineEnd: number }[], name: string): string => {
  const found = symbols.find((s) => s.name === name)
  return found === undefined ? 'missing' : `${found.lineStart}-${found.lineEnd}`
}

describe('makefile adapter: a target with no prerequisites', () => {
  // Provenance: GNU Make manual, Rules (https://www.gnu.org/software/make/manual/make.html#Rules).
  it('keeps the first letter of the next target line', () => {
    const content = 'all:\nbuild:\n\techo build\n'
    expect(span(extractMakefile(content, 'Makefile'), 'build')).toBe('2-3')
  })
})

describe('fortran interface blocks', () => {
  // Provenance: Fortran 2008 standard, INTERFACE block with OPERATOR generic-spec (ISO/IEC 1539-1:2010, 12.4.3.2).
  it('end interface operator(+) closes the interface and the next procedure is found', () => {
    const content = [
      'module ops',
      '  interface operator(+)',
      '    module procedure add_vec',
      '  end interface operator(+)',
      'contains',
      '  integer function after_iface(x)',
      '    integer, intent(in) :: x',
      '    after_iface = x',
      '  end function after_iface',
      'end module ops',
      '',
    ].join('\n')
    expect(span(extractFortran(content, 'ops.f90').symbols, 'after_iface')).toBe('6-9')
  })
})

describe('perl quote-like operators containing hash or braces', () => {
  // Provenance: perlop, Quote-Like Operators (https://perldoc.perl.org/perlop#Quote-and-Quote-like-Operators).
  it('qw(#ff0000) and qr{#} do not start a comment, and the sub after them is found', () => {
    const content = [
      'my @colors = qw(#ff0000 #00ff00);',
      'my $re = qr{#};',
      'sub after_color {',
      '    return 1;',
      '}',
      '',
    ].join('\n')
    expect(span(extractPerl(content, 'a.pl').symbols, 'after_color')).toBe('3-5')
  })
})
