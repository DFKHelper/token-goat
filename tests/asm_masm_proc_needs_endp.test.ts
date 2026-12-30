/** A MASM procedure is listed only when its ENDP closes it, so a NASM or GAS line that merely ends in the word proc is no function. Provenance: HAND-DERIVED from MASM procedure syntax (https://learn.microsoft.com/en-us/cpp/assembler/masm/proc: `label PROC [...]` closed by `label ENDP`) and the NASM instruction forms `call`, `jmp`, `global` and `extern` (https://www.nasm.us/xdoc/2.16.03/html/nasmdoc7.html and https://www.nasm.us/xdoc/2.16.03/html/nasmdoc3.html), which take an operand and open nothing. */

import { describe, expect, it } from 'vitest'

import { extractAsm } from '../src/languages/asm.js'

const NASM = ['global proc', 'extern proc', 'section .text', 'start:', '    call proc', '    jmp proc', '    ret', 'worker:', '    nop', '    ret'].join('\n')

const MASM = ['.CODE', 'MAIN PROC', '    call helper', 'MAIN ENDP', 'helper proc near', '    ret', 'helper endp', 'END MAIN'].join('\n')

describe('a MASM procedure needs its ENDP', () => {
  it('a NASM file lists no function named after call, jmp, global or extern, and keeps its labels spans', () => {
    const symbols = extractAsm(NASM, 'demo.asm').symbols
    expect(symbols.filter((s) => s.kind === 'function')).toEqual([])
    const start = symbols.find((s) => s.name === 'start')
    const worker = symbols.find((s) => s.name === 'worker')
    expect([start?.lineStart, start?.lineEnd]).toEqual([4, 7])
    expect([worker?.lineStart, worker?.lineEnd]).toEqual([8, 10])
  })

  it('a procedure with its ENDP is listed with the span between them, whatever the letter case', () => {
    const procs = extractAsm(MASM, 'demo.asm').symbols.filter((s) => s.kind === 'function').map((s) => [s.name, s.lineStart, s.lineEnd])
    expect(procs).toEqual([['MAIN', 2, 4], ['helper', 5, 7]])
  })

  it('a PROC line with no ENDP after it is not a procedure', () => {
    const lone = ['MAIN PROC', '    ret', 'OTHER ENDP', 'MAIN2 PROC'].join('\n')
    expect(extractAsm(lone, 'demo.asm').symbols.filter((s) => s.kind === 'function')).toEqual([])
  })
})
