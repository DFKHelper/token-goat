// Provenance: HAND-DERIVED: the refused characters are quoteShellPath's win32 set and the expected text is the refusal this change prints.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdInstall } from '../src/cli_install.js'
import { quoteShellPath } from '../src/process_util.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

const HOME_VARS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']

describe.runIf(process.platform === 'win32')('quoteShellPath on win32', () => {
  it.each(['$', '`', '"'])('refuses a path holding %s, naming that character and the path', (character) => {
    const value = `C:/Users/fx${character}3b/token-goat.mjs`
    expect(() => quoteShellPath(value)).toThrow(`${value} contains '${character}'`)
  })
})

describe.runIf(process.platform === 'win32')('cmdInstall for a home path holding a dollar sign', () => {
  let scratch: string
  let home: string
  let savedEnv: Record<string, string | undefined>
  let savedExitCode: typeof process.exitCode
  let restoreEntry: () => void
  let output: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx3b-home-'))
    home = path.join(scratch, 'home$1')
    mkdirSync(home)
    savedEnv = Object.fromEntries(HOME_VARS.map((name) => [name, process.env[name]]))
    for (const name of HOME_VARS) process.env[name] = home
    restoreEntry = pinInstalledEntry(home)
    savedExitCode = process.exitCode
    output = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      output += String(chunk)
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreEntry()
    for (const name of HOME_VARS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    process.exitCode = savedExitCode
    rmSync(scratch, { recursive: true, force: true })
  })

  it.each([
    { host: 'antigravity', options: { antigravity: true } },
    { host: 'gemini', options: { gemini: true } },
    { host: 'qwen', options: { qwen: true } },
  ])('refuses $host before any write, printing the character and no stack trace', async ({ options }) => {
    await cmdInstall(options)
    expect(process.exitCode, 'the refusal sets a failing exit code').toBe(1)
    expect(output, 'the refusal says the path cannot be quoted').toContain('cannot be quoted')
    expect(output, 'the refusal names the offending character').toContain("'$'")
    expect(output, 'no stack trace is printed').not.toMatch(/\n\s+at /)
    expect(readdirSync(home), 'nothing is written under the home path').toEqual([])
  })
})
