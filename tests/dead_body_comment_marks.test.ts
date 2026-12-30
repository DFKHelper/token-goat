/** `dead` strips a comment with the marks of the file's own language: `//` is an operator or plain text in Python, Ruby and Lua, so a name used after it still counts as a use. */
// Provenance: FORMAT-DERIVED. The marks come from the table in src/code_fold.ts (COMMENT_SYNTAX, lines 203-212: `py`/`rb`/`sh` hash, `sql`/`lua` double dash, `ts`/`go`/`php` slash) and the language manuals: Python `//` is floor division, Lua 5.3 `//` is floor division, Ruby `//` is an empty regex literal.
import { describe, expect, it } from 'vitest'

import { suspectsNamedInOtherBodies } from '../src/dead_body_check.js'
import type { SymbolEntry } from '../src/parser_types.js'

function fn(name: string, file: string, lineStart: number, lineEnd: number): SymbolEntry {
  return { filePath: file, name, kind: 'function', lineStart, lineEnd, body: '', docstring: '', parent: '' }
}

/** Whether `helperQ4`, a suspect defined in other.ext, counts as used by the one-line caller in `file`. */
function usedBy(file: string, callerLine: string): boolean {
  const suspect = fn('helperQ4', 'other.ext', 1, 1)
  const caller = fn('callerQ4', file, 1, 2)
  const files = new Map<string, string[]>([[file, [`caller ${callerLine.split('\n')[0] ?? ''}`, ...callerLine.split('\n').slice(1)]], ['other.ext', ['helper']]])
  const used = suspectsNamedInOtherBodies([suspect], [suspect, caller], (f) => files.get(f) ?? null)
  return used.has(suspect)
}

describe('dead_body_check comment marks follow the file language', () => {
  it('counts a name after // as a use in Python, Ruby and Lua, where // is not a comment', () => {
    expect(usedBy('a.py', 'x = total // helperQ4()')).toBe(true)
    expect(usedBy('a.rb', 'x = total // helperQ4')).toBe(true)
    expect(usedBy('a.lua', 'x = total // helperQ4()')).toBe(true)
  })

  it('still ignores a name that only a comment of the language names', () => {
    expect(usedBy('a.py', '# helperQ4')).toBe(false)
    expect(usedBy('a.rb', 'x = 1 # helperQ4')).toBe(false)
    expect(usedBy('a.sh', 'echo hi # helperQ4')).toBe(false)
    expect(usedBy('a.ex', 'x = 1 # helperQ4')).toBe(false)
    expect(usedBy('a.lua', 'x = 1 -- helperQ4')).toBe(false)
    expect(usedBy('a.sql', 'select 1 -- helperQ4')).toBe(false)
    expect(usedBy('a.ts', 'const x = 1 // helperQ4')).toBe(false)
    expect(usedBy('a.go', 'x := 1 // helperQ4')).toBe(false)
    expect(usedBy('a.php', '$x = 1; // helperQ4')).toBe(false)
    expect(usedBy('a.ts', '/* helperQ4 */ const x = 1')).toBe(false)
  })

  it('does not take the marks of another language: # is code in TypeScript, -- is code in Python', () => {
    expect(usedBy('a.ts', 'const x = #helperQ4')).toBe(true)
    expect(usedBy('a.py', 'x = y --helperQ4')).toBe(true)
    expect(usedBy('a.py', 'x = 1 /* helperQ4 */')).toBe(true)
  })

  it('strips nothing in a language it does not know', () => {
    expect(usedBy('a.zzz', 'x // helperQ4')).toBe(true)
    expect(usedBy('a.zzz', 'x # helperQ4')).toBe(true)
    expect(usedBy('a.yml', 'key: v # helperQ4')).toBe(true)
  })
})
