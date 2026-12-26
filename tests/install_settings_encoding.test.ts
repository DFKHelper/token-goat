import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

import { SettingsParseError, installHooks, settingsPath, uninstallHooks } from '../src/install.js'
import { userConfigText } from '../src/util_config.js'

const ENV_KEYS = ['TOKEN_GOAT_HOME', 'CLAUDE_CONFIG_DIR', 'USERPROFILE', 'HOME'] as const
const originalCwd = process.cwd()
let saved: Record<string, string | undefined>
let root: string

useStubbedHookSelftest()

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-settings-encoding-')))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'tg')
  process.env['CLAUDE_CONFIG_DIR'] = path.join(root, 'claude')
  process.env['USERPROFILE'] = path.join(root, 'home')
  process.env['HOME'] = path.join(root, 'home')
  process.chdir(root)
})

afterEach(() => {
  process.chdir(originalCwd)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

describe('the settings file is read in its own encoding', () => {
  it('a UTF-16 settings file with no token-goat hooks is read, not refused, and left byte for byte', () => {
    const file = settingsPath('user')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const bytes = Buffer.from('\ufeff{"theme":"dark"}', 'utf16le')
    fs.writeFileSync(file, bytes)
    expect(uninstallHooks('user')).toBe(false)
    expect(fs.readFileSync(file).equals(bytes)).toBe(true)
  })

  it('installing into a UTF-16 settings file keeps its encoding and adds the hook', () => {
    const file = settingsPath('user')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.from('\ufeff{"theme":"dark"}', 'utf16le'))
    installHooks('user')
    const bytes = fs.readFileSync(file)
    expect(bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))).toBe(true)
    expect(userConfigText(bytes)).toContain('"theme": "dark"')
    expect(userConfigText(bytes)).toContain('"hooks"')
  })

  it('a settings file that is not text at all is still refused in the same words as before', () => {
    const file = settingsPath('user')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0x00, 0x7b]))
    expect(() => uninstallHooks('user')).toThrow(SettingsParseError)
    expect(() => uninstallHooks('user')).toThrow(/is unreadable: it exists but contains invalid JSON/)
  })
})
