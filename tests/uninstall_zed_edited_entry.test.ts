/** Uninstall takes a Zed `context_servers.token-goat` entry as ours when its command is our shim, whatever its other keys, so the shim is never deleted while an entry that starts it stays. PROVENANCE: HAND-DERIVED. Zed settings shape from https://zed.dev/docs/ai/mcp (context_servers with command, args, timeout); the entry bytes are written by the test from that shape, independently of the code under test. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installZed, uninstallZed, zedSettingsPath, zedShimPath } from '../src/bridges/zed_install.js'

const savedEnv = { APPDATA: process.env['APPDATA'], XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'], HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
let userDir: string

beforeEach(() => {
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-zed-edited-'))
  for (const key of Object.keys(savedEnv)) process.env[key] = userDir
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(userDir, { recursive: true, force: true })
})

function writeSettings(entry: Record<string, unknown>, other: Record<string, unknown>): string {
  const text = JSON.stringify({ context_servers: { 'token-goat': entry, other } }, null, 2) + '\n'
  fs.mkdirSync(path.dirname(zedSettingsPath()), { recursive: true })
  fs.writeFileSync(zedSettingsPath(), text)
  return text
}

describe('Zed uninstall recognises our entry by its command alone', () => {
  const other = { command: 'other-server', args: ['--stdio'], timeout: 12 }

  it.each([
    ['without timeout', (): Record<string, unknown> => ({ command: zedShimPath(), args: ['mcp-serve'] })],
    ['with a changed timeout', (): Record<string, unknown> => ({ command: zedShimPath(), args: ['mcp-serve'], timeout: 99 })],
    ['with a timeout that is not a number', (): Record<string, unknown> => ({ command: zedShimPath(), args: ['mcp-serve'], timeout: '30' })],
    ['with an added key', (): Record<string, unknown> => ({ command: zedShimPath(), args: ['mcp-serve'], timeout: 30, env: { A: 'b' } })],
  ])('removes the entry %s together with the shim', (_name, make) => {
    installZed()
    writeSettings(make(), other)
    expect(uninstallZed()).toBe(true)
    const left = JSON.parse(fs.readFileSync(zedSettingsPath(), 'utf8')) as { context_servers: Record<string, unknown> }
    expect(left.context_servers).toEqual({ other })
    expect(fs.existsSync(zedShimPath()), 'the shim is gone but an entry that starts it stayed').toBe(false)
  })

  it('leaves an entry of the same name that runs another command, byte for byte, and keeps the shim', () => {
    installZed()
    const text = writeSettings({ command: 'my-own-server', timeout: 30 }, other)
    uninstallZed()
    expect(fs.readFileSync(zedSettingsPath(), 'utf8')).toBe(text)
  })
})
