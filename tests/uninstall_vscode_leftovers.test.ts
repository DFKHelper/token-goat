// Provenance: HAND-DERIVED: installs through the real VS Code bridge into a scratch home and project, then runs the real cmdUninstall and runPurge.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookClient from '../src/hook_client.js'

vi.mock('../src/hook_client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookClient>()
  return { ...actual, queryServers: () => Promise.resolve([]) }
})

import { createdLedgerPath, recordTurnedOffSetting, turnedOffSettingEntry } from '../src/bridges/created_configs.js'
import { installVscode, restoreVscodeClaudeHooks, vscodeClaudeHooksRestoreBlocked, vscodeHooksDir, vscodeUserSettingsPath } from '../src/bridges/vscode_install.js'
import { copilotHooksFilePaths } from '../src/bridges/copilot_cli_install.js'
import { cmdUninstall, leftoverIntegrations, runPurge } from '../src/cli_install.js'
import { _resetDataDirCacheForTesting, dataDir } from '../src/constants.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TOKEN_GOAT_HOME', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME']

describe('uninstall and purge when VS Code still uses token-goat', () => {
  let scratch: string
  let home: string
  let project: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let restoreEntry: () => void
  let savedExitCode: typeof process.exitCode
  let output: string

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unin-vscode-')))
    home = path.join(scratch, 'home')
    project = path.join(scratch, 'proj')
    fs.mkdirSync(home)
    fs.mkdirSync(project)
    savedCwd = process.cwd()
    process.chdir(project)
    savedEnv = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]))
    for (const variable of ENV_KEYS) process.env[variable] = home
    process.env['TOKEN_GOAT_HOME'] = path.join(scratch, 'tghome')
    process.env['CLAUDE_CONFIG_DIR'] = path.join(scratch, 'claude')
    delete process.env['COPILOT_HOME']
    _resetDataDirCacheForTesting()
    // A root a variable names is purged only when it holds a proof file, so one is written.
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(path.join(dataDir(), 'install-id'), 'scratch-install-id\n')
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
    for (const name of ENV_KEYS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    _resetDataDirCacheForTesting()
    process.exitCode = savedExitCode
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  it('uninstall --copilot names the project VS Code install, its shared hooks file and the command', async () => {
    installVscode({ project: true, projectRoot: project })
    const hooksFile = copilotHooksFilePaths(vscodeHooksDir({ project: true, projectRoot: project }))[0] as string
    expect(fs.existsSync(hooksFile)).toBe(true)
    await cmdUninstall({ copilot: true })
    expect(output).toContain('VS Code')
    expect(output).toContain('token-goat uninstall --vscode')
    expect(output).not.toContain('--vscode --user')
    expect(output).toContain(path.basename(hooksFile))
  })

  it('names the user VS Code install with the --user command', async () => {
    installVscode({ project: false })
    expect(leftoverIntegrations({}).map((l) => l.flag)).toContain('--vscode --user')
    await cmdUninstall({ copilot: true })
    expect(output).toContain('token-goat uninstall --vscode --user')
  })

  it('says nothing about VS Code when it was never installed, and when --vscode was passed', async () => {
    expect(leftoverIntegrations({}).map((l) => l.flag)).not.toContain('--vscode')
    installVscode({ project: true, projectRoot: project })
    expect(leftoverIntegrations({ vscode: true }).map((l) => l.flag)).not.toContain('--vscode')
  })

  it('--purge keeps the record that restores chat.useClaudeHooks while the setting is still off', async () => {
    const settings = vscodeUserSettingsPath()
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": false\n}\n')
    recordTurnedOffSetting(settings, 'chat.useClaudeHooks')
    expect(await runPurge()).toBe(0)
    expect(output).toContain('Kept')
    expect(restoreVscodeClaudeHooks()).toBe(true)
    expect(fs.readFileSync(settings, 'utf8')).toContain('"chat.useClaudeHooks": true')
  })

  it('a settings file that cannot be parsed keeps the record, says so, and a second uninstall after the repair restores the setting', async () => {
    const settings = vscodeUserSettingsPath()
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": false,,,\n  "editor.fontSize": \n')
    recordTurnedOffSetting(settings, 'chat.useClaudeHooks')
    await cmdUninstall({ vscode: true })
    expect(output).toContain(`NOTE: ${settings} could not be read, so chat.useClaudeHooks was left as it is.`)
    expect(output).toContain('token-goat uninstall --vscode')
    expect(process.exitCode).toBe(1)
    expect(turnedOffSettingEntry(settings, 'chat.useClaudeHooks')).toBeDefined()
    expect(fs.readFileSync(settings, 'utf8')).toContain(',,,')
    process.exitCode = undefined
    fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": false\n}\n')
    output = ''
    await cmdUninstall({ vscode: true })
    expect(output).toContain('Turned chat.useClaudeHooks back on')
    expect(output).not.toContain('could not be read')
    expect(fs.readFileSync(settings, 'utf8')).toContain('"chat.useClaudeHooks": true')
    expect(turnedOffSettingEntry(settings, 'chat.useClaudeHooks')).toBeUndefined()
    expect(process.exitCode).not.toBe(1)
  })

  it('a settings file the user deleted drops the record without a note', () => {
    const settings = vscodeUserSettingsPath()
    recordTurnedOffSetting(settings, 'chat.useClaudeHooks')
    expect(restoreVscodeClaudeHooks()).toBe(false)
    expect(turnedOffSettingEntry(settings, 'chat.useClaudeHooks')).toBeUndefined()
    expect(vscodeClaudeHooksRestoreBlocked()).toBeUndefined()
  })

  it('a value the user changed drops the record', () => {
    const settings = vscodeUserSettingsPath()
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": true\n}\n')
    recordTurnedOffSetting(settings, 'chat.useClaudeHooks')
    expect(restoreVscodeClaudeHooks()).toBe(false)
    expect(turnedOffSettingEntry(settings, 'chat.useClaudeHooks')).toBeUndefined()
  })

  it('--purge removes the record once the user has changed the setting back', async () => {
    const settings = vscodeUserSettingsPath()
    fs.mkdirSync(path.dirname(settings), { recursive: true })
    fs.writeFileSync(settings, '{\n  "chat.useClaudeHooks": true\n}\n')
    recordTurnedOffSetting(settings, 'chat.useClaudeHooks')
    expect(await runPurge()).toBe(0)
    expect(fs.existsSync(createdLedgerPath())).toBe(false)
  })
})
