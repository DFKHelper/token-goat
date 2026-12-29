// Provenance: CAPTURE: the hook entries are the ones the real installHooks wrote into a scratch settings.json, then moved by the test to the settings.local.json a user would have put them in; Claude Code reads settings.local.json beside settings.json (https://docs.claude.com/en/docs/claude-code/settings).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookClient from '../src/hook_client.js'

vi.mock('../src/hook_client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookClient>()
  return { ...actual, queryServers: () => Promise.resolve([]) }
})

import { cmdUninstall } from '../src/cli_install.js'
import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { installHooks, settingsPath } from '../src/install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

// Side-effect import: registers every hook handler before an install narrows its matchers, as cmdInstall does.
import '../src/relay.js'

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'TOKEN_GOAT_HOME', 'TOKEN_GOAT_CLAUDE_EXEC_FORM_HOOKS']

useStubbedHookSelftest()

describe('uninstall names a settings file the hooks were moved to', () => {
  let scratch: string
  let project: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let savedExitCode: typeof process.exitCode
  let output: string

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-unin-moved-')))
    project = path.join(scratch, 'proj')
    fs.mkdirSync(path.join(scratch, 'home'))
    fs.mkdirSync(project)
    savedCwd = process.cwd()
    process.chdir(project)
    savedEnv = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]))
    for (const variable of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) process.env[variable] = path.join(scratch, 'home')
    process.env['CLAUDE_CONFIG_DIR'] = path.join(scratch, 'claude')
    process.env['TOKEN_GOAT_HOME'] = path.join(scratch, 'tghome')
    process.env['TOKEN_GOAT_CLAUDE_EXEC_FORM_HOOKS'] = '0'
    _resetDataDirCacheForTesting()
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

  /** Installs the user-scope hooks, then moves the whole `hooks` map out of settings.json into `local`, leaving settings.json without hooks. */
  function moveHooksTo(local: string): void {
    installHooks('user')
    const file = settingsPath('user')
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    const hooks = settings['hooks']
    delete settings['hooks']
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
    fs.mkdirSync(path.dirname(local), { recursive: true })
    fs.writeFileSync(local, `${JSON.stringify({ hooks }, null, 2)}\n`)
  }

  it('names the project settings.local.json that still runs the shim and leaves it as it is', async () => {
    const local = path.join(project, '.claude', 'settings.local.json')
    moveHooksTo(local)
    const before = fs.readFileSync(local, 'utf8')
    await cmdUninstall({ claudecode: true })
    expect(output).toContain('No token-goat hooks to remove (user).')
    expect(output).toContain(`NOTE: ${local} still holds a token-goat hook, so it was left as it is. Delete that hook by hand if you no longer want it.`)
    expect(fs.readFileSync(local, 'utf8')).toBe(before)
    expect(process.exitCode).not.toBe(1)
  })

  it('names the user settings.local.json too', async () => {
    const local = path.join(scratch, 'claude', 'settings.local.json')
    moveHooksTo(local)
    await cmdUninstall({ claudecode: true })
    expect(output).toContain(`NOTE: ${local} still holds a token-goat hook`)
  })

  it('prints no note for a project that holds no hook of ours', async () => {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash(ls)"]}}\n')
    await cmdUninstall({ claudecode: true })
    expect(output).toContain('No token-goat hooks to remove (user).')
    expect(output).not.toContain('still holds a token-goat hook')
  })
})
