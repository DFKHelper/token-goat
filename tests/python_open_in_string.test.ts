/** Python code that only mentions `open` inside a string is not a read of that file (bash_extractors.ts `extractPythonFileRead`). */
import { describe, expect, it } from 'vitest'

import { extractPythonFileRead } from '../src/bash_extractors.js'

// HAND-DERIVED: each command is written out by hand; whether `open(` is a call or text is decided by Python's own grammar, not by this repo's matcher.
describe('extractPythonFileRead and an open that is only text in a string', () => {
  it('ignores an open call written inside a string literal (direct form)', () => {
    expect(extractPythonFileRead(`python3 -c "print('''open('src/a.ts')''')"`)).toBeNull()
  })

  it('ignores the word open inside a string when a path literal sits elsewhere (indirect form)', () => {
    expect(extractPythonFileRead(`python3 -c "x='src/a.ts'; print('call open(p) later')"`)).toBeNull()
  })

  it('ignores the same text in a heredoc body', () => {
    const cmd = "python3 - << 'PYEOF'\nx = 'src/a.ts'\nprint('call open(p) later')\nPYEOF"
    expect(extractPythonFileRead(cmd)).toBeNull()
  })

  it('still counts a real open call, also when the code holds such a string', () => {
    expect(extractPythonFileRead(`python3 -c "print(open('src/a.ts').read()); note='open(x)'"`)?.filePath).toBe('src/a.ts')
    expect(extractPythonFileRead(`py -c "print(open('src/a.ts').read())"`)?.filePath).toBe('src/a.ts')
  })

  it('still counts a real indirect open whose path literal is elsewhere', () => {
    expect(extractPythonFileRead(`python3 -c "p='src/a.ts'; print(open(p).read())"`)?.filePath).toBe('src/a.ts')
  })

  it('keeps today\'s answer for a real call inside an evaluated string', () => {
    expect(extractPythonFileRead(`python3 -c "exec(\\"print(open('src/a.ts').read())\\")"`)?.filePath).toBe('src/a.ts')
  })
})
