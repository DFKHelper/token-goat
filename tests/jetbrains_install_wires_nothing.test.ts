// Provenance: HAND-DERIVED: the README paragraph for JetBrains says there is no integration; install must write nothing and say so, never print "Installed" for files no JetBrains product reads.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { jetbrainsInstructionsPath, jetbrainsProjectMcpPath, jetbrainsUserMcpPath } from '../src/bridges/jetbrains_install.js'
import { cmdInstall } from '../src/cli_install.js'
import { IDE_HOSTS_WITHOUT_PROBE, noHeadlessProbeMessage } from '../src/doctor_probe.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const HOME_VARS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']

describe('install for JetBrains writes nothing and says so', () => {
  let scratch: string
  let cwdDir: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let savedExitCode: typeof process.exitCode
  let restoreEntry: () => void
  let output: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'tg-jb-nothing-'))
    cwdDir = path.join(scratch, 'cwd')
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

  it('--jetbrains at user scope writes no file and prints no "Installed" line', async () => {
    await cmdInstall({ jetbrains: true, index: false })

    expect(existsSync(jetbrainsUserMcpPath())).toBe(false)
    expect(existsSync(jetbrainsInstructionsPath('user'))).toBe(false)
    expect(output).toContain('Nothing is wired for JetBrains')
    expect(output).not.toMatch(/Installed token-goat JetBrains/)
  })

  it('--jetbrains --project writes nothing under the project', async () => {
    await cmdInstall({ jetbrains: true, project: true, index: false })

    expect(existsSync(jetbrainsProjectMcpPath(cwdDir))).toBe(false)
    expect(existsSync(jetbrainsInstructionsPath('project', cwdDir))).toBe(false)
    expect(output).toContain('Nothing is wired for JetBrains')
  })

  it('--all does not list JetBrains as installed and writes none of its files', async () => {
    await cmdInstall({ all: true, index: false })

    expect(existsSync(jetbrainsUserMcpPath())).toBe(false)
    expect(existsSync(jetbrainsInstructionsPath('user'))).toBe(false)
    expect(output).not.toMatch(/Installed token-goat JetBrains/)
    expect(output).not.toMatch(/JetBrains MCP integration/)
  })

  it('doctor --probe jetbrains says the same: nothing is wired', () => {
    expect(IDE_HOSTS_WITHOUT_PROBE.has('jetbrains')).toBe(true)
    expect(noHeadlessProbeMessage('jetbrains')).toContain('Nothing is wired for JetBrains')
    expect(noHeadlessProbeMessage('vscode')).not.toContain('Nothing is wired')
  })
})
