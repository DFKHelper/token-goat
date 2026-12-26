/** The upgrade's `install --sync-installed` refreshes Claude Code only where it is installed. PROVENANCE: HAND-DERIVED. The expectations are the user-visible files a Claude Code install writes (settings.json, CLAUDE.md, skills/token-goat), read off what `token-goat install` leaves in the scratch config folder; the flag is the one performUpgrade passes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cmdInstall } from '../src/cli_install.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { clearModuleCaches } from '../src/reset.js'

type InstallOpts = Parameters<typeof cmdInstall>[0]

let root = ''
let claudeDir = ''
let originalCwd = ''

beforeEach(() => {
  originalCwd = process.cwd()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sync-installed-')))
  claudeDir = path.join(root, 'claude')
  fs.mkdirSync(claudeDir)
  fs.mkdirSync(path.join(root, 'project'))
  process.chdir(path.join(root, 'project'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir)
  setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  process.chdir(originalCwd)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  _resetDataDirCacheForTesting()
  clearModuleCaches()
  fs.rmSync(root, { recursive: true, force: true })
})

function claudeFiles(): string[] {
  return [path.join(claudeDir, 'settings.json'), path.join(claudeDir, 'CLAUDE.md'), path.join(claudeDir, 'skills', 'token-goat', 'SKILL.md')]
}

describe('install --sync-installed (the upgrade sync)', () => {
  it('adds no Claude Code hooks, CLAUDE.md block or skill when Claude Code is not installed', async () => {
    // Stands in for an upgrade of a machine where only another harness is installed.
    await cmdInstall({ dev: true, index: false, syncInstalled: true } as InstallOpts)
    for (const file of claudeFiles()) expect(fs.existsSync(file), file).toBe(false)
  })

  it('repairs a Claude Code install that is already there, even a partial one', async () => {
    await cmdInstall({ dev: true, index: false } as InstallOpts)
    const settings = path.join(claudeDir, 'settings.json')
    const wired = JSON.parse(fs.readFileSync(settings, 'utf8')) as { hooks: Record<string, unknown> }
    delete wired.hooks.PostToolUse
    fs.writeFileSync(settings, JSON.stringify(wired, null, 2))
    await cmdInstall({ dev: true, index: false, syncInstalled: true } as InstallOpts)
    const after = JSON.parse(fs.readFileSync(settings, 'utf8')) as { hooks: Record<string, unknown> }
    expect(Object.keys(after.hooks)).toContain('PostToolUse')
  })
})
