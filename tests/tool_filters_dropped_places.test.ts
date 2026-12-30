/** A filter that drops findings says where they were: up to ten places as path and line, then how many more. Provenance: HAND-DERIVED from the line shapes of ruff 0.14.14 (tests/fixtures/ruff-0.14.14-check.txt), ripgrep -n -C output and tsc's two diagnostic formats; counts are computed by the test, not by the filters. */
import { describe, expect, it } from 'vitest'

import { filterByName } from '../src/tool_filters/index.js'

const ruff = filterByName('ruff')!
const rg = filterByName('rg')!
const tsc = filterByName('tsc')!

const ruffFull = (file: string, line: number): string =>
  [`F401 [*] \`m${line}\` imported but unused`, ` --> ${file}:${line}:8`, '  |', `${line} | import m${line}`, '  |', `help: Remove unused import: \`m${line}\``, ''].join('\n')

describe('ruff summary names the places it hides', () => {
  it('lists ten places of a 14-finding code in the concise format, then the rest', () => {
    const lines = Array.from({ length: 14 }, (_, i) => `${i % 2 ? 'b' : 'a'}.py:${i + 1}:8: F401 [*] \`m${i}\` imported but unused`)
    const out = ruff.apply([...lines, 'Found 14 errors.'].join('\n'), '', 1, ['ruff', 'check', '.']).text
    expect(out).toContain('F401: 14 occurrences in 2 files')
    for (let i = 0; i < 10; i++) expect(out).toContain(`${i % 2 ? 'b' : 'a'}.py:${i + 1}`)
    expect(out).not.toContain('a.py:11')
    expect(out).toContain('and 4 more')
  })

  it('lists the places of the full format and of a Windows path', () => {
    const files = ['C:\\proj\\a.py', 'C:\\proj\\b.py']
    const text = Array.from({ length: 4 }, (_, i) => ruffFull(files[i % 2]!, i + 1)).join('\n') + '\nFound 4 errors.'
    const out = ruff.apply(text, '', 1, ['ruff', 'check', '.']).text
    expect(out).toContain('F401: 4 occurrences in 2 files')
    expect(out).toContain('C:\\proj\\a.py:1')
    expect(out).toContain('C:\\proj\\b.py:4')
    expect(out).not.toContain('and 0 more')
  })
})

describe('rg group cut names the groups it hides', () => {
  const group = (name: string): string => [`${name}:12:  const value = lookup()`, `${name}-13-  return value`].join('\n')
  it('lists ten hidden groups as path and line, then the rest', () => {
    const names = Array.from({ length: 20 }, (_, i) => `src/mod_${String.fromCharCode(97 + i)}.ts`)
    const out = rg.apply(names.map(group).join('\n--\n'), '', 0, ['rg', '-n', '-C', '1', 'value']).text
    expect(out).toContain('15 more match groups suppressed')
    for (const n of names.slice(5, 15)) expect(out).toContain(`${n}:12`)
    expect(out).not.toContain(`${names[15]}:12, `)
    expect(out).toContain('and 5 more')
  })
})

describe('tsc per-code cut names the errors it hides', () => {
  it('lists the dropped places in the old format and then counts the rest', () => {
    const lines = Array.from({ length: 16 }, (_, i) => `C:\\proj\\src\\f${i}.ts(${i + 10},5): error TS2304: Cannot find name 'x${i}'.`)
    const out = tsc.apply(lines.join('\n'), '', 2, ['tsc', '--noEmit']).text
    expect(out).toContain('dropped 13 more TS2304 errors')
    for (let i = 3; i < 13; i++) expect(out).toContain(`C:\\proj\\src\\f${i}.ts:${i + 10}`)
    expect(out).not.toContain('f13.ts:23')
    expect(out).toContain('and 3 more')
  })

  it('reads the new format too', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `src/f${i}.ts:${i + 1}:3 - error TS2322: Type 'a' is not assignable to type 'b'.`)
    const out = tsc.apply(lines.join('\n'), '', 2, ['tsc', '--noEmit']).text
    expect(out).toContain('dropped 2 more TS2322 errors')
    expect(out).toContain('src/f3.ts:4')
    expect(out).toContain('src/f4.ts:5')
  })
})
