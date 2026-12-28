/** Zed quotes a context server's command only when the entry also carries `args`, so a shim path with a space (a Windows profile folder such as "John Smith") ran as its first word and the server never started, though install reported success. The managed entry now carries a non-empty `args`; an entry an older version wrote without it is refreshed on the next install, and an entry the user changed stays. PROVENANCE: FORMAT-DERIVED from the 399-N15 report's reading of Zed's crates/project/src/context_server_store shell_builder.rs `build` (quotes the command only when args exist; not re-read this run, so the trigger is unverified against a running Zed). The legacy two-key entry is the shape tests/install_zed.test.ts pinned before this change. File paths are HAND-DERIVED. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installZed, zedSettingsPath, zedShimPath } from '../src/bridges/zed_install.js'

const ENV_KEYS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE'] as const
const saved: Record<string, string | undefined> = {}
let userDir = ''

beforeEach(() => {
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-zed-args-'))
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    process.env[key] = userDir
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(userDir, { recursive: true, force: true })
})

function entry(): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(zedSettingsPath(), 'utf8')) as { context_servers: Record<string, Record<string, unknown>> }
  return parsed.context_servers['token-goat'] as Record<string, unknown>
}

function writeEntry(value: Record<string, unknown>): string {
  const text = JSON.stringify({ context_servers: { 'token-goat': value } }, null, 2) + '\n'
  fs.mkdirSync(path.dirname(zedSettingsPath()), { recursive: true })
  fs.writeFileSync(zedSettingsPath(), text)
  return text
}

describe('Zed managed server carries args', () => {
  it('a fresh install writes a non-empty args array', () => {
    installZed()
    const args = entry()['args']
    expect(Array.isArray(args) && args.length > 0, `args was ${JSON.stringify(args)}`).toBe(true)
  })

  it('an entry an older version wrote without args is refreshed on the next install', () => {
    installZed()
    writeEntry({ command: zedShimPath(), timeout: 30000 })
    const result = installZed()
    expect(result.alreadyInstalled).toBe(false)
    const args = entry()['args']
    expect(Array.isArray(args) && args.length > 0, `args was ${JSON.stringify(args)}`).toBe(true)
    expect(entry()['command']).toBe(zedShimPath())
    expect(installZed().alreadyInstalled).toBe(true)
  })

  it('an entry the user changed stays exactly as written', () => {
    installZed()
    const changed = writeEntry({ command: zedShimPath(), timeout: 90000, env: { TG_NOTE: 'mine' } })
    installZed()
    expect(fs.readFileSync(zedSettingsPath(), 'utf8')).toBe(changed)
    const withArgs = writeEntry({ command: zedShimPath(), args: ['mine'], timeout: 30000 })
    installZed()
    expect(fs.readFileSync(zedSettingsPath(), 'utf8')).toBe(withArgs)
  })
})

// FORMAT-DERIVED: Zed reads a context server's `timeout` in seconds (capped at 600), per the 401-P57 report's reading of Zed's context_server settings; the previous token-goat release wrote 30000, which is 8.3 hours capped to 10 minutes.
describe('Zed managed server timeout is in seconds', () => {
  it('a fresh install writes 30', () => {
    installZed()
    expect(entry()['timeout']).toBe(30)
  })

  it('an entry that still holds 30000 with our own args is ours and is replaced by a new install', () => {
    installZed()
    const args = entry()['args']
    writeEntry({ command: zedShimPath(), args, timeout: 30000 })
    expect(installZed().alreadyInstalled).toBe(false)
    expect(entry()['timeout']).toBe(30)
    expect(entry()['args']).toEqual(args)
    expect(installZed().alreadyInstalled).toBe(true)
  })

  it('an entry with 30000 and the user\'s own extra key stays as written', () => {
    installZed()
    const args = entry()['args']
    const changed = writeEntry({ command: zedShimPath(), args, timeout: 30000, env: { TG_NOTE: 'mine' } })
    installZed()
    expect(fs.readFileSync(zedSettingsPath(), 'utf8')).toBe(changed)
  })
})
