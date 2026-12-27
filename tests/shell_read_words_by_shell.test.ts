import { describe, expect, it } from 'vitest'

import { deliveredLineNumbers, isWholeFileDump, pureFileReadPath } from '../src/hooks_bash_commands.js'

// HAND-DERIVED. `type` and `gc` read a file only in PowerShell and cmd; in a posix shell `type` is a builtin and `gc` is another program (the rule extractCatFile already states).
describe('type and gc as file readers, by shell', () => {
  it.each(['type README.md', 'gc README.md'])('a posix call with `%s` is no file read', (cmd) => {
    expect(pureFileReadPath(cmd, 'posix')).toBeNull()
    expect(deliveredLineNumbers(cmd, 3, 'posix')).toBeNull()
    expect(isWholeFileDump(cmd, 'README.md', 'posix')).toBe(false)
  })

  it.each(['powershell', undefined])('the same words stay a file read in shell %s', (shell) => {
    expect(pureFileReadPath('type README.md', shell)).toBe('README.md')
    expect(pureFileReadPath('gc README.md', shell)).toBe('README.md')
    expect(deliveredLineNumbers('type README.md', 2, shell)).toEqual([1, 2])
    expect(isWholeFileDump('gc README.md', 'README.md', shell)).toBe(true)
  })

  it('cat stays a file read in a posix call', () => {
    expect(pureFileReadPath('cat README.md', 'posix')).toBe('README.md')
    expect(isWholeFileDump('cat README.md', 'README.md', 'posix')).toBe(true)
  })
})
