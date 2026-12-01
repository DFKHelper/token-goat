// Provenance: HAND-DERIVED: the planted binary is a copy of process.execPath; the not-found result is runGit's spawn-error contract (exitCode -1, unfinished).
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runGit } from '../src/util.js'

// libuv skips the working directory for a bare name when the parent env sets NoDefaultCurrentDirectoryInExePath, so this row clears it to reach the search.
describe.runIf(process.platform === 'win32')('runGit with git absent from PATH and a git.exe planted in the working directory', () => {
  let scratch: string
  let savedCwd: string
  let savedPath: string | undefined
  let savedNoDefault: string | undefined

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx3b-git-'))
    const checkout = path.join(scratch, 'checkout')
    mkdirSync(checkout)
    copyFileSync(process.execPath, path.join(checkout, 'git.exe'))
    const emptyPath = path.join(scratch, 'empty-path')
    mkdirSync(emptyPath)
    savedCwd = process.cwd()
    process.chdir(checkout)
    savedPath = process.env['PATH']
    process.env['PATH'] = emptyPath
    savedNoDefault = process.env['NoDefaultCurrentDirectoryInExePath']
    delete process.env['NoDefaultCurrentDirectoryInExePath']
  })

  afterEach(() => {
    process.chdir(savedCwd)
    if (savedPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = savedPath
    if (savedNoDefault === undefined) delete process.env['NoDefaultCurrentDirectoryInExePath']
    else process.env['NoDefaultCurrentDirectoryInExePath'] = savedNoDefault
    rmSync(scratch, { recursive: true, force: true })
  })

  it('reports git as not found instead of running the planted binary', () => {
    const result = runGit(['--version'])
    expect(result.exitCode, 'a binary planted in the working directory ran').toBe(-1)
  })
})

describe('runGit with git on PATH and a git.exe planted in the working directory', () => {
  let scratch: string
  let savedCwd: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx3b-git-'))
    const checkout = path.join(scratch, 'checkout')
    mkdirSync(checkout)
    copyFileSync(process.execPath, path.join(checkout, 'git.exe'))
    savedCwd = process.cwd()
    process.chdir(checkout)
  })

  afterEach(() => {
    process.chdir(savedCwd)
    rmSync(scratch, { recursive: true, force: true })
  })

  it('still runs the git found on PATH', () => {
    const result = runGit(['--version'])
    expect(result.exitCode, 'the git on PATH did not run').toBe(0)
    expect(result.stdout).toMatch(/^git version /)
  })
})
