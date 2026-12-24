import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cmdUninstall } from '../src/cli_install.js'
import { codexHookScriptPath } from '../src/bridges/codex_install.js'
import { copilotCliConfigPath } from '../src/bridges/copilot_cli_install.js'
import { claudeHookScriptPath } from '../src/install.js'
import { takeFailedRemovals } from '../src/util.js'

// A non-empty directory where a file token-goat removes belongs: the delete fails with a non-ENOENT error on every platform, and the uninstall must exit 1 naming that path while the other hosts are still processed.
describe('cmdUninstall when a file it must remove cannot be deleted', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home: string
  let cwd: string
  let stderr: string[]
  let stdout: string[]

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uninstall-undeletable-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    // Copilot CLI uninstall also walks the project scope at cwd, so run from the temp home, never the repo.
    cwd = process.cwd()
    process.chdir(home)
    stderr = []
    stdout = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    process.chdir(cwd)
    fs.rmSync(home, { recursive: true, force: true })
    process.exitCode = undefined
    takeFailedRemovals()
    vi.restoreAllMocks()
  })

  function occupy(file: string): void {
    fs.mkdirSync(file, { recursive: true })
    fs.writeFileSync(path.join(file, 'occupant'), 'x')
  }

  it('Copilot CLI: a hooks config that cannot be deleted is named on stderr and sets exit 1', async () => {
    const stuck = copilotCliConfigPath()
    occupy(stuck)
    await expect(cmdUninstall({ copilot: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
    // The removal reports the undeletable file, so the "Removed" and "No token-goat ... to remove" lines must not print.
    expect(stderr.join('')).toContain('Could not remove all of the token-goat Copilot CLI integration.')
    expect(stdout.join('')).not.toContain('Removed token-goat Copilot CLI integration.')
    expect(stdout.join('')).not.toContain('No token-goat Copilot CLI integration to remove.')
  })

  it('Codex: a hook script that cannot be deleted is named on stderr and sets exit 1', async () => {
    const stuck = codexHookScriptPath()
    occupy(stuck)
    await expect(cmdUninstall({ codex: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
    expect(stderr.join('')).toContain('Could not remove all of the token-goat Codex CLI integration.')
    expect(stdout.join('')).not.toContain('Removed token-goat Codex CLI integration.')
    expect(stdout.join('')).not.toContain('No token-goat Codex CLI integration to remove.')
  })

  it('Codex with the base Claude Code uninstall: the Claude Code file is named, and the Codex line is not blamed', async () => {
    const stuck = claudeHookScriptPath()
    occupy(stuck)
    await expect(cmdUninstall({ claudecode: true, codex: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
    expect(stderr.join('')).toContain('Could not remove all of the token-goat Claude Code integration.')
    expect(stderr.join('')).not.toContain('Could not remove all of the token-goat Codex CLI integration.')
    expect(stdout.join('')).toMatch(/Removed token-goat Codex CLI integration\.|No token-goat Codex CLI integration to remove\./)
  })
})
