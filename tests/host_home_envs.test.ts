// Gemini CLI, Qwen Code, pi and OpenClaw read their config from a folder an environment variable can move; install, uninstall, the installed check (doctor) and the leftover list resolve their paths through the same functions, so these rows set the variable and look at where the files land. FORMAT-DERIVED: GEMINI_CLI_HOME is "the root directory for Gemini CLI's user-level configuration ... a `.gemini` folder inside this directory" (https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md); QWEN_HOME "Customizes the global configuration directory (default: ~/.qwen) ... An empty string is treated as unset" (https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/settings.md); PI_CODING_AGENT_DIR is the config directory when it is not `~/.pi/agent` (https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/CHANGELOG.md, entry for `--agent-dir`); OPENCLAW_STATE_DIR "State directory (default ~/.openclaw)" and OPENCLAW_CONFIG_PATH "Config file (default ~/.openclaw/openclaw.json)" (https://docs.openclaw.ai/help/environment).
import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { geminiSettingsPath, installGemini, isGeminiInstalled, uninstallGemini } from '../src/bridges/gemini_install.js'
import { installOpenclaw, isOpenclawInstalled, openclawConfigPath, openclawPluginPath, uninstallOpenclaw } from '../src/bridges/openclaw_install.js'
import { installPi, isPiInstalled, piGlobalExtensionPath, uninstallPi } from '../src/bridges/pi_install.js'
import { installQwen, isQwenInstalled, qwenSettingsPath, uninstallQwen } from '../src/bridges/qwen_install.js'
import '../src/relay.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

const VARS = ['GEMINI_CLI_HOME', 'QWEN_HOME', 'PI_CODING_AGENT_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH']

let base: string
let userHome: string
let elsewhere: string
let restoreEntry: () => void
let origCwd: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-home-'))
  userHome = path.join(base, 'user')
  elsewhere = path.join(base, 'elsewhere')
  fs.mkdirSync(userHome)
  fs.mkdirSync(elsewhere)
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(userHome)
  restoreEntry = pinInstalledEntry(base)
  origCwd = process.cwd()
  process.chdir(base)
  for (const v of VARS) delete process.env[v]
})

afterEach(() => {
  for (const v of VARS) delete process.env[v]
  process.chdir(origCwd)
  restoreEntry()
  fs.rmSync(base, { recursive: true, force: true })
})

function inside(p: string, dir: string): boolean {
  return p.startsWith(dir + path.sep)
}

describe('Gemini CLI home', () => {
  it('writes under GEMINI_CLI_HOME/.gemini and nothing under ~/.gemini; uninstall and the installed check follow', () => {
    process.env['GEMINI_CLI_HOME'] = elsewhere
    installGemini()
    expect(geminiSettingsPath()).toBe(path.join(elsewhere, '.gemini', 'settings.json'))
    expect(fs.existsSync(geminiSettingsPath())).toBe(true)
    expect(fs.existsSync(path.join(userHome, '.gemini'))).toBe(false)
    expect(isGeminiInstalled()).toBe(true)
    expect(uninstallGemini()).toBe(true)
    expect(isGeminiInstalled()).toBe(false)
  })

  it('falls back to ~/.gemini when unset or empty', () => {
    expect(geminiSettingsPath()).toBe(path.join(userHome, '.gemini', 'settings.json'))
    process.env['GEMINI_CLI_HOME'] = ''
    expect(geminiSettingsPath()).toBe(path.join(userHome, '.gemini', 'settings.json'))
  })
})

describe('Qwen Code home', () => {
  it('writes settings.json directly under QWEN_HOME and nothing under ~/.qwen; uninstall and the installed check follow', () => {
    process.env['QWEN_HOME'] = elsewhere
    installQwen()
    expect(qwenSettingsPath()).toBe(path.join(elsewhere, 'settings.json'))
    expect(fs.existsSync(qwenSettingsPath())).toBe(true)
    expect(fs.existsSync(path.join(userHome, '.qwen'))).toBe(false)
    expect(isQwenInstalled()).toBe(true)
    expect(uninstallQwen()).toBe(true)
    expect(isQwenInstalled()).toBe(false)
  })

  it('resolves a relative QWEN_HOME from the working directory and falls back to ~/.qwen when unset or empty', () => {
    process.env['QWEN_HOME'] = 'rel-qwen'
    expect(qwenSettingsPath()).toBe(path.join(path.resolve('rel-qwen'), 'settings.json'))
    process.env['QWEN_HOME'] = ''
    expect(qwenSettingsPath()).toBe(path.join(userHome, '.qwen', 'settings.json'))
  })
})

describe('pi agent directory', () => {
  it('writes the extension under PI_CODING_AGENT_DIR/extensions and nothing under ~/.pi; uninstall and the installed check follow', () => {
    process.env['PI_CODING_AGENT_DIR'] = elsewhere
    installPi()
    expect(piGlobalExtensionPath()).toBe(path.join(elsewhere, 'extensions', 'token-goat.ts'))
    expect(fs.existsSync(piGlobalExtensionPath())).toBe(true)
    expect(fs.existsSync(path.join(userHome, '.pi'))).toBe(false)
    expect(isPiInstalled()).toBe(true)
    expect(uninstallPi()).toBe(true)
    expect(isPiInstalled()).toBe(false)
  })

  it('falls back to ~/.pi/agent when unset or empty', () => {
    process.env['PI_CODING_AGENT_DIR'] = ''
    expect(piGlobalExtensionPath()).toBe(path.join(userHome, '.pi', 'agent', 'extensions', 'token-goat.ts'))
  })
})

describe('OpenClaw state and config', () => {
  it('keeps the config and the plugin under OPENCLAW_STATE_DIR and nothing under ~/.openclaw', () => {
    process.env['OPENCLAW_STATE_DIR'] = elsewhere
    installOpenclaw()
    expect(openclawConfigPath()).toBe(path.join(elsewhere, 'openclaw.json'))
    expect(inside(openclawPluginPath(), elsewhere)).toBe(true)
    expect(fs.existsSync(openclawConfigPath())).toBe(true)
    expect(fs.existsSync(path.join(userHome, '.openclaw'))).toBe(false)
    expect(isOpenclawInstalled()).toBe(true)
    expect(uninstallOpenclaw()).toBe(true)
    expect(isOpenclawInstalled()).toBe(false)
  })

  it('writes the config where OPENCLAW_CONFIG_PATH names it, which wins over the state folder', () => {
    const state = path.join(base, 'state')
    const config = path.join(base, 'conf', 'custom.json')
    process.env['OPENCLAW_STATE_DIR'] = state
    process.env['OPENCLAW_CONFIG_PATH'] = config
    installOpenclaw()
    expect(openclawConfigPath()).toBe(config)
    expect(fs.existsSync(config)).toBe(true)
    expect(fs.existsSync(path.join(state, 'openclaw.json'))).toBe(false)
    expect(isOpenclawInstalled()).toBe(true)
    expect(uninstallOpenclaw()).toBe(true)
    expect(isOpenclawInstalled()).toBe(false)
  })

  it('falls back to ~/.openclaw when both are unset or empty', () => {
    process.env['OPENCLAW_STATE_DIR'] = ''
    process.env['OPENCLAW_CONFIG_PATH'] = ''
    expect(openclawConfigPath()).toBe(path.join(userHome, '.openclaw', 'openclaw.json'))
  })
})
