import { describe, expect, it, vi } from 'vitest'

import { extractFortran } from '../src/languages/fortran.js'
import { SpanCollector } from '../src/languages/span_collector.js'

// Provenance: HAND-DERIVED. Sources are written from the C preprocessor conditional grammar that gfortran applies to .F90 files (#if, #ifdef, #ifndef, #elif, #else, #endif); the expected spans are counted by hand from the arrays below.

function spans(src: string, file = 'u.F90'): string[] {
  return extractFortran(src, file).symbols.map((s) => `${s.kind} ${s.name} ${s.lineStart}-${s.lineEnd}${s.parent === '' ? '' : ` in ${s.parent}`}`)
}

describe('Fortran routine ends at its own end when both arms of a conditional open it', () => {
  const MPI = [
    'module solver',
    'contains',
    '#ifdef USE_MPI',
    '  subroutine step(a, comm)',
    '#else',
    '  subroutine step(a)',
    '#endif',
    '    a = a + 1.0',
    '  end subroutine step',
    '  subroutine finish(a)',
    '    a = 0.0',
    '  end subroutine finish',
    'end module solver',
  ]

  it('lists the routine once, closed by the one end, and keeps the routines after it', () => {
    expect(spans(MPI.join('\n'))).toEqual(['module solver 1-13', 'subroutine step 4-9 in solver', 'subroutine finish 10-12 in solver'])
  })

  it('reads the #ifndef, #if and #elif forms the same way', () => {
    for (const head of ['#ifndef X', '#if defined(X)']) {
      const lines = [...MPI]
      lines[2] = head
      expect(spans(lines.join('\n')), head).toEqual(['module solver 1-13', 'subroutine step 4-9 in solver', 'subroutine finish 10-12 in solver'])
    }
    const three = ['module m', 'contains', '#if A', '  subroutine s(a)', '#elif B', '  subroutine s(a, b)', '#else', '  subroutine s(a, b, c)', '#endif', '  end subroutine s', '  subroutine t', '  end subroutine t', 'end module m']
    expect(spans(three.join('\n'))).toEqual(['module m 1-13', 'subroutine s 4-10 in m', 'subroutine t 11-12 in m'])
  })

  it('reads a fixed-form file the same way', () => {
    const fixed = ['#ifdef X', '      subroutine step(a)', '#else', '      subroutine step(a, b)', '#endif', '      a = 1', '      end subroutine step', '      subroutine next', '      end subroutine next']
    expect(spans(fixed.join('\n'), 'u.F')).toEqual(['subroutine step 2-7', 'subroutine next 8-9'])
  })

  // Nearby shapes that must read as before.
  it('keeps two routines of different names in the two arms as two routines', () => {
    const src = ['module m', 'contains', '#ifdef X', '  subroutine a', '  end subroutine a', '#else', '  subroutine b', '  end subroutine b', '#endif', 'end module m']
    expect(spans(src.join('\n'))).toEqual(['module m 1-10', 'subroutine a 4-5 in m', 'subroutine b 7-8 in m'])
  })

  it('keeps a plain #define, an #include and a conditional with no #else as before', () => {
    const src = ['module m', '#define N 3', '#include "x.h"', 'contains', '#ifdef X', '  subroutine a', '#endif', '  end subroutine a', '  subroutine b', '  end subroutine b', 'end module m']
    expect(spans(src.join('\n'))).toEqual(['module m 1-11', 'subroutine a 6-8 in m', 'subroutine b 9-10 in m'])
  })

  it('does not read a comment or a string that mentions #else as a conditional', () => {
    const src = ['module m', 'contains', '  subroutine a', "    print *, '#else'", '! #else', '  end subroutine a', '  subroutine b', '  end subroutine b', 'end module m']
    expect(spans(src.join('\n'))).toEqual(['module m 1-9', 'subroutine a 3-6 in m', 'subroutine b 7-8 in m'])
  })

  // Provenance: HAND-DERIVED. The input is generated: unclosed module headers in each of the two arms, the second arm in reverse order.
  const unclosedArms = (count: number): string => {
    const arm = Array.from({ length: count }, (_, i) => `module m${i}`)
    return ['#ifdef X', ...arm, '#else', ...[...arm].reverse(), '#endif', 'end module m0'].join('\n')
  }

  it('finds the header a later arm repeats without walking every held one', () => {
    const count = 1000
    const names = vi.spyOn(SpanCollector.prototype, 'name')
    try {
      const list = extractFortran(unclosedArms(count), 'u.F90').symbols
      expect(list).toHaveLength(count)
      expect(names.mock.calls.length).toBeGreaterThan(0)
      expect(names.mock.calls.length).toBeLessThan(count * 20)
    } finally {
      names.mockRestore()
    }
  })

  it('holds more unclosed headers than one call can take as arguments', () => {
    expect(extractFortran(unclosedArms(130000), 'u.F90').symbols[0]!.name).toBe('m0')
  })

  it('keeps a routine that opens in the first arm only and ends after the conditional', () => {
    const src = ['module m', 'contains', '#ifdef X', '  subroutine a', '#else', '#endif', '  end subroutine a', '  subroutine b', '  end subroutine b', 'end module m']
    expect(spans(src.join('\n'))).toEqual(['module m 1-10', 'subroutine a 4-7 in m', 'subroutine b 8-9 in m'])
  })
})
