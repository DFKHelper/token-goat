import { describe, expect, it } from 'vitest'

import { runTokenGoat, stripFinalLineBreak, type ExecFileLike } from '../src/launcher'

// HAND-DERIVED: indented retrieved text (a code block) as a command prints it, one final line break after the last line.
const INDENTED = '    first line indented\n\n  second\n'

describe('runTokenGoat keeps the edge whitespace of retrieved text', () => {
  it('removes only the final line break', () => {
    expect(stripFinalLineBreak(INDENTED)).toBe('    first line indented\n\n  second')
    expect(stripFinalLineBreak('a\r\n')).toBe('a')
    expect(stripFinalLineBreak('a\n\n')).toBe('a\n')
    expect(stripFinalLineBreak('  \n')).toBe('  ')
    expect(stripFinalLineBreak('')).toBe('')
  })

  it('returns output whose first line starts with four spaces with them intact', async () => {
    const fake: ExecFileLike = (_file, _args, _options, callback) => {
      callback(null, INDENTED, '')
    }
    const text = await runTokenGoat(['retrieve', 'abc'], undefined, { execFileImpl: fake })
    expect(text.startsWith('    first line indented')).toBe(true)
    expect(text.endsWith('second')).toBe(true)
  })
})
