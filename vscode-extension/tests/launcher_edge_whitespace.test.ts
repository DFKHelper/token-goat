import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { resetEntrypointCacheForTests, runTokenGoat, stripFinalLineBreak, type ExecFileLike } from '../src/launcher'

// Provenance: FORMAT-DERIVED from vscode-extension/src/launcher.ts::resolveTokenGoatEntrypoint: Windows reads token-goat.cmd and the script its shim names (the shape npm writes, as in tests/security.test.ts), other platforms take a `token-goat` file on PATH whose first line is a node shebang.
const savedPath = process.env['PATH']
const savedPathCap = process.env['Path']
const madeDirs: string[] = []

/** Puts a stand-in `token-goat` first on PATH for the row that calls it, so the row never needs the runner to have the real one installed. */
async function putStandInOnPath(): Promise<void> {
  const binDir = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'tg-launcher-edge-bin-')))
  madeDirs.push(binDir)
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(binDir, 'token-goat.mjs'), '// stand-in entrypoint\n')
    await fs.writeFile(path.join(binDir, 'token-goat.cmd'), ['@ECHO off', 'SET dp0=%~dp0', '"%dp0%node.exe"  "%dp0%token-goat.mjs" %*'].join('\r\n'))
  } else {
    const binPath = path.join(binDir, 'token-goat')
    await fs.writeFile(binPath, '#!/usr/bin/env node\n')
    await fs.chmod(binPath, 0o755)
  }
  process.env['PATH'] = `${binDir}${path.delimiter}${savedPath ?? ''}`
  process.env['Path'] = process.env['PATH']
  resetEntrypointCacheForTests()
}

afterEach(async () => {
  if (savedPath === undefined) delete process.env['PATH']
  else process.env['PATH'] = savedPath
  if (savedPathCap === undefined) delete process.env['Path']
  else process.env['Path'] = savedPathCap
  resetEntrypointCacheForTests()
  for (const dir of madeDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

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
    await putStandInOnPath()
    const fake: ExecFileLike = (_file, _args, _options, callback) => {
      callback(null, INDENTED, '')
    }
    const text = await runTokenGoat(['retrieve', 'abc'], undefined, { execFileImpl: fake })
    expect(text.startsWith('    first line indented')).toBe(true)
    expect(text.endsWith('second')).toBe(true)
  })
})
