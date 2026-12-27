// HAND-DERIVED: PowerShell `$( ... )` subexpression syntax inside a double-quoted string (about_Quoting_Rules); the lines are made up. Work is counted as reads of the line's characters through a Proxy, never as time.
import { describe, expect, it } from 'vitest'

import { extractPowershell, maskPowershellStrings } from '../src/languages/powershell_idx.js'

/** How many characters of `line` the masking pass reads. */
function charReads(line: string): number {
  let reads = 0
  const counted = new Proxy(new String(line), {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++
      return Reflect.get(target, prop, target) as unknown
    },
  }) as unknown as string
  maskPowershellStrings(counted, null)
  return reads
}

describe('unclosed `$(` openers in a double-quoted string', () => {
  it('the work for one line grows linearly with its length', () => {
    const small = '"' + '$('.repeat(500)
    const large = '"' + '$('.repeat(2000)
    expect(charReads(small)).toBeLessThanOrEqual(8 * small.length)
    expect(charReads(large)).toBeLessThanOrEqual(8 * large.length)
  })

  it('a closed subexpression after unclosed ones is still blanked', () => {
    const line = '"$( $(x) tail'
    const masked = maskPowershellStrings(line, null)
    expect(masked.quote).toBe('"')
    expect(masked.code).toHaveLength(line.length)
    expect(masked.code.trim()).toBe('"')
  })
})

describe('closed subexpressions keep their handling', () => {
  it('nested closed subexpressions and quotes inside them are blanked and the string closes', () => {
    const masked = maskPowershellStrings('$a = "x $( f ($( g ")" ) ) y" + 1', null)
    expect(masked.quote).toBeNull()
    expect(masked.code).not.toContain('f')
    expect(masked.code).not.toContain('g')
    expect(masked.code.endsWith('" + 1')).toBe(true)
  })

  it('a function after a line of unclosed openers is still found, with braces counted right', () => {
    const src = ['function First {', '  $s = "a $($($($( b"', '}', '', 'function Second {', '  1', '}', ''].join('\n')
    const names = extractPowershell(src, 'a.ps1').symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['First', 'Second']))
  })

  it('a here-string after nested subexpressions masks its braces', () => {
    const src = ['function One {', '  $t = "a $( ($( 1 )) ) b"', '  $h = @"', '  { not code', '"@', '}', '', 'function Two {', '}', ''].join('\n')
    const names = extractPowershell(src, 'a.ps1').symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['One', 'Two']))
  })
})
