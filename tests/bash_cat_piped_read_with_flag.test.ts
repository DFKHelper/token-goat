import { describe, it, expect } from 'vitest'
import { extractCatFile } from '../src/bash_extractors.js'

// HAND-DERIVED: command lines an agent types for a read followed by a pipe, a redirect or a second command; the Get-Content ones are the PowerShell spellings of the same shapes.
describe('extractCatFile: a read that is piped, redirected or chained is not a whole-file read', () => {
  it.each([
    'Get-Content src/app.ts -Raw | Select-String foo',
    'Get-Content src/app.ts -Raw | Set-Content out.ts',
    'cat src/a.ts -n | head -20',
    'cat src/a.ts -n > copy.ts',
    'cat src/a.ts -n < in.txt',
    'cat src/a.ts -n; ls',
    'cat src/a.ts -n && echo done',
  ])('%s is left to the other handlers', (cmd) => {
    expect(extractCatFile(cmd)).toBeNull()
  })

  it('the same read alone is judged as before', () => {
    expect(extractCatFile('Get-Content src/app.ts -Raw')?.filePath).toBe('src/app.ts')
    expect(extractCatFile('cat src/a.ts -n')?.filePath).toBe('src/a.ts')
    expect(extractCatFile('cat src/a.ts -n 2>&1')?.filePath).toBe('src/a.ts')
  })

  it('a quoted path that holds one of those characters stays a plain read', () => {
    expect(extractCatFile('cat "src/a&b.ts" -n')?.filePath).toBe('src/a&b.ts')
    expect(extractCatFile("cat 'src/a|b.ts' -n")?.filePath).toBe('src/a|b.ts')
  })
})
