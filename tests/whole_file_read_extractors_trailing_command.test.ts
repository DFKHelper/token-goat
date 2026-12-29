import { describe, it, expect } from 'vitest'
import {
  extractCatSourceFile,
  extractCatFile,
  extractCatFilesMulti,
  extractWslCatFile,
  extractPowerShellWrappedGetContent,
} from '../src/bash_extractors.js'

// HAND-DERIVED: shell grammar. A command that pipes, redirects or chains after the read does not print the file whole into the conversation, so a whole-file judge must answer nothing for it.
const TAILS = [' | jq .name', ' > out.ts', ' ; echo hi', ' && echo hi'] as const

interface Row {
  readonly name: string
  readonly plain: string
  readonly judge: (cmd: string) => unknown
}

const ROWS: readonly Row[] = [
  { name: 'extractCatSourceFile', plain: 'cat src/a.ts', judge: extractCatSourceFile },
  { name: 'extractCatFile', plain: 'cat src/a.ts', judge: (c) => extractCatFile(c) },
  { name: 'extractCatFilesMulti', plain: 'cat src/a.ts src/b.ts', judge: (c) => extractCatFilesMulti(c) },
  { name: 'extractWslCatFile', plain: 'wsl bash -c "cat /mnt/c/Projects/app/src/a.ts"', judge: extractWslCatFile },
  { name: 'extractWslCatFile -d', plain: 'wsl -d Ubuntu bash -c "cat -n /mnt/d/Projects/app/src/a.ts"', judge: extractWslCatFile },
  { name: 'extractPowerShellWrappedGetContent', plain: 'powershell -Command "Get-Content src/a.ts"', judge: (c) => extractPowerShellWrappedGetContent(c) },
]
// extractPowerShellFileMethodRead, extractNodeFileRead and extractPythonFileRead judge the interpreter's own text, which has no shell end; a tail after the closing quote still answers there and is reported, not pinned.

describe('whole-file read extractors answer nothing when more follows the read', () => {
  for (const row of ROWS) {
    it(`${row.name}: the plain form is still judged`, () => {
      expect(row.judge(row.plain)).not.toBeNull()
    })
    for (const tail of TAILS) {
      it(`${row.name}: ${JSON.stringify(tail)} after the read is not judged`, () => {
        expect(row.judge(row.plain + tail)).toBeNull()
      })
    }
  }
})

describe('extractWslCatFile keeps the whole line in view', () => {
  it('a redirect or pipe inside the quotes is not judged', () => {
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/app/src/a.ts | jq .name"')).toBeNull()
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/app/src/a.ts > /mnt/c/Projects/app/out.ts"')).toBeNull()
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/app/src/a.ts>out.ts"')).toBeNull()
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/app/src/a.ts; rm x"')).toBeNull()
  })
  it('the plain form names the Windows path', () => {
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/app/src/a.ts"')?.filePath).toBe('C:/Projects/app/src/a.ts')
  })
  it('a path with a space never turns into a wrong path', () => {
    const r = extractWslCatFile('wsl bash -c "cat /mnt/c/My Projects/a.ts"')
    expect(r === null || r.filePath === 'C:/My Projects/a.ts').toBe(true)
    expect(extractWslCatFile('wsl bash -c "cat /mnt/c/Projects/a.ts b.ts"')).toBeNull()
  })
})
