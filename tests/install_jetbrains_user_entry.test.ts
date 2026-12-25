// A JetBrains MCP config can already hold a `token-goat` server the user wrote. Install must not replace it and uninstall must not delete it: only the entry token-goat itself writes is ours.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installJetbrains, jetbrainsProjectMcpPath, uninstallJetbrains } from '../src/bridges/jetbrains_install.js'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME'] as const

let base: string
let work: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jetbrains-entry-')))
  work = path.join(base, 'work')
  fs.mkdirSync(work, { recursive: true })
  // The installer must never reach the real home directory even if a fix is incomplete.
  const home = path.join(base, 'home')
  fs.mkdirSync(home, { recursive: true })
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['APPDATA'] = path.join(home, 'AppData', 'Roaming')
  process.env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local')
  process.env['XDG_DATA_HOME'] = path.join(base, 'share')
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(base, { recursive: true, force: true })
})

// HAND-DERIVED: a server the user registered under the name token-goat; its command and args are not ours.
const USER_ENTRY = { command: '/opt/my-tool/bin/serve', args: ['--stdio'] }
const OTHER_ENTRY = { command: 'other-server' }

function writeConfig(servers: Record<string, unknown>): string {
  const p = jetbrainsProjectMcpPath(work)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`)
  return p
}

describe('JetBrains token-goat server entry ownership', () => {
  it('refuses to replace a token-goat entry the user wrote, and leaves the file as it was', () => {
    const p = writeConfig({ 'token-goat': USER_ENTRY, other: OTHER_ENTRY })
    const before = fs.readFileSync(p)

    expect(() => installJetbrains({ project: true, projectRoot: work })).toThrow(/token-goat did not write/)
    expect(fs.readFileSync(p)).toEqual(before)
  })

  it('uninstall leaves a token-goat entry the user wrote, byte for byte', () => {
    const p = writeConfig({ 'token-goat': USER_ENTRY, other: OTHER_ENTRY })
    const before = fs.readFileSync(p)

    expect(uninstallJetbrains({ project: true, projectRoot: work })).toBe(false)
    expect(fs.readFileSync(p)).toEqual(before)
  })

  it('install, install again and uninstall restore the user file byte for byte', () => {
    const p = writeConfig({ other: OTHER_ENTRY })
    const before = fs.readFileSync(p)

    installJetbrains({ project: true, projectRoot: work })
    expect(JSON.parse(fs.readFileSync(p, 'utf8')).mcpServers['token-goat']).toBeDefined()
    expect(installJetbrains({ project: true, projectRoot: work }).alreadyInstalled).toBe(true)

    expect(uninstallJetbrains({ project: true, projectRoot: work })).toBe(true)
    expect(fs.readFileSync(p)).toEqual(before)
  })
})
