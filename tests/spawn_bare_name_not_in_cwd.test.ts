// Provenance: HAND-DERIVED: planted binary is a copy of process.execPath; not-found is runGit's exitCode -1.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runGit } from '../src/util.js'

describe.runIf(process.platform === 'win32')('isGhAvailable with gh absent from PATH and a gh.exe planted in the working directory', () => {
  let scratch: string
  let savedCwd: string
  let savedPath: string | undefined
  let savedNoDefault: string | undefined

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx5-gh-'))
    const checkout = path.join(scratch, 'checkout')
    mkdirSync(checkout)
    copyFileSync(process.execPath, path.join(checkout, 'gh.exe'))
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

  it('reports gh as absent instead of running the planted binary', async () => {
    vi.resetModules()
    const { isGhAvailable } = await import('../src/pr_slice.js')
    expect(isGhAvailable(), 'a gh.exe planted in the working directory ran').toBe(false)
  })
})

describe.runIf(process.platform === 'win32')('isGhAvailable with gh on PATH', () => {
  let scratch: string
  let savedPath: string | undefined

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx5-gh-'))
    const binDir = path.join(scratch, 'bin')
    mkdirSync(binDir)
    copyFileSync(process.execPath, path.join(binDir, 'gh.exe'))
    savedPath = process.env['PATH']
    process.env['PATH'] = binDir
  })

  afterEach(() => {
    if (savedPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = savedPath
    rmSync(scratch, { recursive: true, force: true })
  })

  it('still reports the gh found on PATH', async () => {
    vi.resetModules()
    const { isGhAvailable } = await import('../src/pr_slice.js')
    expect(isGhAvailable(), 'the gh on PATH did not run').toBe(true)
  })
})

// libuv searches cwd for a bare name unless NoDefaultCurrentDirectoryInExePath is set, so this row unsets it.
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
