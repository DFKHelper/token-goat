// Provenance: HAND-DERIVED. The keys plugins.allow, plugins.deny and plugins.enabled come from the task brief (the OpenClaw plugin docs were not read this run, so their exact semantics are UNVERIFIED); config texts are written by hand.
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

import { installOpenclaw, openclawConfigPath, openclawEntrySidecarPath, openclawPluginPath } from '../src/bridges/openclaw_install.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-openclaw-off-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
})

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

function writeConfig(text: string): string {
  const p = openclawConfigPath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
  return p
}

describe('installOpenclaw when the user config keeps the plugin off', () => {
  it.each([
    ['allow list without it', '{ "plugins": { "allow": ["other"] } }', 'plugins.allow'],
    ['deny list with it', '{ "plugins": { "deny": ["token-goat"] } }', 'plugins.deny'],
    ['plugins switched off', '{ "plugins": { "enabled": false } }', 'plugins.enabled'],
  ])('%s: finishes, keeps the user choice, names the key', (_label, text, key) => {
    writeConfig(text)
    const result = installOpenclaw()
    expect(fs.existsSync(openclawPluginPath())).toBe(true)
    const written = JSON.parse(fs.readFileSync(openclawConfigPath(), 'utf8')) as { plugins: Record<string, unknown> }
    const before = (JSON.parse(text) as { plugins: Record<string, unknown> }).plugins
    for (const k of ['allow', 'deny', 'enabled']) expect(written.plugins[k]).toEqual(before[k])
    expect(result.notices).toHaveLength(1)
    expect(result.notices[0]).toContain(key)
  })

  it('says nothing when the config lets the plugin run', () => {
    writeConfig('{ "plugins": { "allow": ["other", "token-goat"], "deny": ["x"], "enabled": true } }')
    expect(installOpenclaw().notices).toEqual([])
    expect(installOpenclaw().notices).toEqual([])
  })

  it('still says it on a repeat run that has nothing to write', () => {
    writeConfig('{ "plugins": { "allow": ["other"] } }')
    installOpenclaw()
    const again = installOpenclaw()
    expect(again.alreadyInstalled).toBe(true)
    expect(again.notices).toHaveLength(1)
  })
})

describe('installOpenclaw with a JSON5 config', () => {
  it('reads comments and trailing commas without refusing', () => {
    writeConfig('{\n  // mine\n  "gateway": { "port": 1, },\n}\n')
    const result = installOpenclaw()
    expect(result.notices).toEqual([])
    expect(fs.readFileSync(openclawConfigPath(), 'utf8')).toContain('// mine')
  })

  it('leaves unquoted keys byte for byte and prints the lines to add by hand', () => {
    const text = '{\n  // mine\n  gateway: { port: 4141 },\n  plugins: { allow: ["other"], },\n}\n'
    const p = writeConfig(text)
    const result = installOpenclaw()
    expect(fs.readFileSync(p, 'utf8')).toBe(text)
    expect(fs.readdirSync(path.dirname(p)).filter((f) => f.includes('.bak'))).toEqual([])
    expect(fs.existsSync(openclawPluginPath())).toBe(true)
    expect(fs.existsSync(openclawEntrySidecarPath())).toBe(true)
    expect(result.alreadyInstalled).toBe(false)
    const joined = result.notices.join('\n')
    expect(joined).toContain(JSON.stringify(openclawPluginPath()))
    expect(joined).toContain('"token-goat"')
    expect(joined).toContain('plugins.load.paths')
    expect(joined).toContain('plugins.entries')
  })

  it('still refuses a file that is broken in a way JSON5 does not allow', () => {
    const text = '{ gateway: { port: 4141 }, '
    const p = writeConfig(text)
    expect(() => installOpenclaw()).toThrow(/invalid JSON/)
    expect(fs.readFileSync(p, 'utf8')).toBe(text)
    expect(fs.existsSync(openclawPluginPath())).toBe(false)
  })
})
