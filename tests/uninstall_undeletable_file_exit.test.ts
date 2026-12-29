import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookClient from '../src/hook_client.js'
import type * as Purge from '../src/purge.js'
import { cmdUninstall } from '../src/cli_install.js'
import { codexHookScriptPath } from '../src/bridges/codex_install.js'
import { copilotCliConfigPath } from '../src/bridges/copilot_cli_install.js'
import { claudeHookScriptPath } from '../src/install.js'
import { takeFailedRemovals } from '../src/util.js'

const purgeState = vi.hoisted(() => ({ failed: [] as Array<{ path: string; reason: string }> }))

// `--purge` is mocked: the real one deletes the data directories, which this file cannot confine to its temp home. Everything else the purge reaches is real.
vi.mock('../src/purge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Purge>()
  return { ...actual, purgeDataDirectories: () => ({ removed: [], absent: [], failed: purgeState.failed }) }
})
vi.mock('../src/hook_client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookClient>()
  return { ...actual, queryServers: () => Promise.resolve([]) }
})

// A non-empty directory where a file token-goat removes belongs: the delete fails with a non-ENOENT error on every platform, and the uninstall must exit 1 naming that path while the other hosts are still processed.
describe('cmdUninstall when a file it must remove cannot be deleted', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, COPILOT_HOME: process.env.COPILOT_HOME }
  let home: string
  let cwd: string
  let stderr: string[]
  let stdout: string[]

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uninstall-undeletable-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    // Each host resolves its config dir from these variables first, so they point into the temp home too.
    process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude')
    process.env.CODEX_HOME = path.join(home, '.codex')
    process.env.COPILOT_HOME = path.join(home, '.copilot')
    purgeState.failed = []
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
    for (const key of Object.keys(saved) as Array<keyof typeof saved>) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    process.chdir(cwd)
    fs.rmSync(home, { recursive: true, force: true })
    process.exitCode = undefined
    purgeState.failed = []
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

  // Provenance: HAND-DERIVED. The test makes its own link, so a linked Codex home is tried on every machine; the message must carry the spelling the user gave.
  it('Codex: the stuck file is named by the spelling given when the Codex home is a link', async () => {
    const real = path.join(home, 'codex-real')
    const link = path.join(home, 'codex-link')
    fs.mkdirSync(real)
    fs.symlinkSync(real, link, 'junction')
    process.env.CODEX_HOME = link
    const stuck = codexHookScriptPath()
    expect(stuck.startsWith(link)).toBe(true)
    occupy(stuck)
    await expect(cmdUninstall({ codex: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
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

  // A clean purge must not overwrite the exit code a failed removal already set: the failure list is drained after the purge, so this is the only place it is still visible.
  it('a clean purge after an undeletable base Claude Code file still exits 1', async () => {
    const stuck = claudeHookScriptPath()
    occupy(stuck)
    await expect(cmdUninstall({ claudecode: true, purge: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
  })

  it('a clean purge after an undeletable host file still exits 1', async () => {
    const stuck = copilotCliConfigPath()
    occupy(stuck)
    await expect(cmdUninstall({ copilot: true, purge: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
  })

  it('a purge that fails exits 1 and names the directory it could not purge', async () => {
    purgeState.failed = [{ path: path.join(home, 'held'), reason: 'EBUSY: resource busy or locked' }]
    await expect(cmdUninstall({ purge: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(stderr.join('')).toContain('token-goat: could not purge ')
  })
})
