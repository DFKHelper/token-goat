import { describe, it, expect } from 'vitest'
import {
  extractCatSourceFile,
  extractCatFile,
  extractCatFilesMulti,
  extractWslCatFile,
  extractPowerShellWrappedGetContent,
  extractPowerShellFileMethodRead,
  extractNodeFileRead,
  extractPythonFileRead,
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
  { name: 'extractPowerShellFileMethodRead', plain: '[IO.File]::ReadAllText(\'src/a.ts\')', judge: (c) => extractPowerShellFileMethodRead(c) },
  { name: 'extractPowerShellFileMethodRead wrapped', plain: 'powershell -Command "[IO.File]::ReadAllText(\'src/a.ts\')"', judge: (c) => extractPowerShellFileMethodRead(c) },
  { name: 'extractNodeFileRead', plain: 'node -e "console.log(require(\'fs\').readFileSync(\'src/a.ts\',\'utf8\'))"', judge: extractNodeFileRead },
  { name: 'extractPythonFileRead', plain: 'python -c "print(open(\'src/a.ts\').read())"', judge: extractPythonFileRead },
]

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

describe('interpreter readers: a trailing 2>&1 and text inside the quotes', () => {
  // HAND-DERIVED: shell grammar. Only an operator outside the quotes ends the program text; one inside is part of the program, and the file is judged by whether it is still printed whole.
  const WHOLE = [
    { name: 'node', judge: extractNodeFileRead, cmd: 'node -e "console.log(require(\'fs\').readFileSync(\'src/a.ts\',\'utf8\'))" 2>&1' },
    { name: 'node ; inside the program', judge: extractNodeFileRead, cmd: 'node -e "const fs=require(\'fs\'); console.log(fs.readFileSync(\'src/a.ts\',\'utf8\'))"' },
    { name: 'python', judge: extractPythonFileRead, cmd: 'python -c "print(open(\'src/a.ts\').read())" 2>&1' },
    { name: 'python ; inside the program', judge: extractPythonFileRead, cmd: 'python -c "import sys; print(open(\'src/a.ts\').read())"' },
    { name: 'powershell method', judge: (c: string) => extractPowerShellFileMethodRead(c), cmd: '[IO.File]::ReadAllText(\'src/a.ts\') 2>&1' },
    { name: 'powershell ; inside the program', judge: (c: string) => extractPowerShellFileMethodRead(c), cmd: 'powershell -Command "[IO.File]::ReadAllText(\'src/a.ts\'); Write-Host done"' },
  ]
  for (const row of WHOLE) {
    it(`${row.name}: still judged a whole-file read`, () => {
      expect(row.judge(row.cmd)).not.toBeNull()
    })
  }
  it('a pipe inside the PowerShell program narrows the read', () => {
    expect(extractPowerShellFileMethodRead('powershell -Command "[IO.File]::ReadAllText(\'src/a.ts\') | Select-Object -First 5"')).toBeNull()
  })
  it('a heredoc program is not mistaken for a trailing command', () => {
    expect(extractPythonFileRead("python3 - << 'PYEOF'\nprint(open('src/a.ts').read())\nPYEOF")).not.toBeNull()
  })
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
