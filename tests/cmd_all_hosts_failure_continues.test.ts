// Provenance: HAND-DERIVED: the failing host is a stub that throws; every other host runs its real installer against a temp home.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CodexInstall from '../src/bridges/codex_install.js'

vi.mock('../src/bridges/codex_install.js', async (importOriginal) => ({
  ...(await importOriginal<typeof CodexInstall>()),
  installCodex: () => {
    throw new Error('codex boom')
  },
}))

import { cmdInstall } from '../src/cli_install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

const HOME_VARS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']

describe('cmdInstall when one host fails', () => {
  let scratch: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let savedExitCode: typeof process.exitCode
  let restoreEntry: () => void
  let output: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'tg-all-fail-'))
    const cwdDir = path.join(scratch, 'cwd')
    const home = path.join(scratch, 'home')
    mkdirSync(cwdDir)
    mkdirSync(home)
    savedCwd = process.cwd()
    process.chdir(cwdDir)
    savedEnv = Object.fromEntries(HOME_VARS.map((name) => [name, process.env[name]]))
    for (const variable of HOME_VARS) process.env[variable] = home
    restoreEntry = pinInstalledEntry(home)
    savedExitCode = process.exitCode
    output = ''
    const capture = (chunk: string | Uint8Array): boolean => {
      output += String(chunk)
      return true
    }
    vi.spyOn(process.stderr, 'write').mockImplementation(capture)
    vi.spyOn(process.stdout, 'write').mockImplementation(capture)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreEntry()
    process.chdir(savedCwd)
    for (const name of HOME_VARS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    process.exitCode = savedExitCode
    rmSync(scratch, { recursive: true, force: true })
  })

  it('--all records the failure, installs the later hosts, names the failure at the end and exits 1', async () => {
    await cmdInstall({ all: true, index: false })

    expect(output, 'a host after codex still ran').toContain('Gemini CLI integration')
    expect(output, 'the failure is named').toContain('codex: codex boom')
    expect(output.indexOf('Gemini CLI integration'), 'the failure comes after the other hosts').toBeLessThan(output.indexOf('codex: codex boom'))
    expect(process.exitCode).toBe(1)
  })

  it('--auto records the failure, installs the later hosts, names the failure at the end and exits 1', async () => {
    await cmdInstall({ auto: true, codex: true, gemini: true, index: false })

    expect(output, 'a host after codex still ran').toContain('Gemini CLI integration')
    expect(output, 'the failure is named').toContain('codex: codex boom')
    expect(process.exitCode).toBe(1)
  })

  it('a host named alone still throws', async () => {
    await expect(cmdInstall({ codex: true, index: false })).rejects.toThrow('codex boom')
  })
})
