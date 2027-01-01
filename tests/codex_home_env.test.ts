// Codex CLI reads its config from $CODEX_HOME, else ~/.codex. install, uninstall and doctor all resolve their paths through codexHomeDir(), so these tests drive install/uninstall with the variable set and look at where the files land. FORMAT-DERIVED from `find_codex_home` in https://github.com/openai/codex/blob/main/codex-rs/utils/home-dir/src/lib.rs ("can be specified by the `CODEX_HOME` environment variable. If not set, defaults to `~/.codex`"; the variable is filtered with `!val.is_empty()`, so only an empty value counts as unset).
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

import { parse, stringify } from 'smol-toml'

import { codexAgentsPath, codexConfigPath, codexHomeDir, codexHookScriptPath, installCodex, isCodexInstalled, uninstallCodex } from '../src/bridges/codex_install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

let base: string
let userHome: string
let codexHome: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-home-'))
  userHome = path.join(base, 'user')
  codexHome = path.join(base, 'elsewhere')
  fs.mkdirSync(userHome)
  fs.mkdirSync(codexHome)
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(userHome)
})

afterEach(() => {
  delete process.env['CODEX_HOME']
  fs.rmSync(base, { recursive: true, force: true })
})

describe('Codex home resolution', () => {
  it('writes config, AGENTS.md and the shim under CODEX_HOME and nothing under ~/.codex', () => {
    process.env['CODEX_HOME'] = codexHome
    installCodex()
    for (const p of [codexConfigPath(), codexAgentsPath(), codexHookScriptPath()]) {
      expect(p.startsWith(codexHome + path.sep), p).toBe(true)
      expect(fs.existsSync(p), p).toBe(true)
    }
    expect(fs.existsSync(path.join(userHome, '.codex'))).toBe(false)
    expect(isCodexInstalled()).toBe(true)
  })

  it('uninstall removes what install wrote under CODEX_HOME', () => {
    process.env['CODEX_HOME'] = codexHome
    installCodex()
    expect(fs.existsSync(path.join(codexHome, 'config.toml'))).toBe(true)
    uninstallCodex()
    expect(isCodexInstalled()).toBe(false)
    expect(fs.existsSync(codexHookScriptPath())).toBe(false)
  })

  it('falls back to ~/.codex when CODEX_HOME is unset or empty', () => {
    expect(codexHomeDir()).toBe(path.join(userHome, '.codex'))
    process.env['CODEX_HOME'] = ''
    expect(codexHomeDir()).toBe(path.join(userHome, '.codex'))
    installCodex()
    expect(fs.existsSync(path.join(userHome, '.codex', 'config.toml'))).toBe(true)
  })
})

// FORMAT-DERIVED: Codex resolves CODEX_HOME to its real path (`find_codex_home` in codex-rs/utils/home-dir/src/lib.rs, rust-v0.180.0) and keys a hook's trust `<config path>:<event>:<group>:<handler>` under it, so a key written under the unresolved spelling is never found. The link, the spellings and every trust entry are HAND-DERIVED.
describe('a CODEX_HOME reached through a link', () => {
  const stateOf = (): Record<string, { trusted_hash?: string }> => {
    const config = parse(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')) as { hooks?: { state?: Record<string, { trusted_hash?: string }> } }
    return config.hooks?.state ?? {}
  }
  const linkTo = (): string => {
    const link = path.join(base, 'link')
    fs.symlinkSync(codexHome, link, 'junction')
    return link
  }
  // Rewrites every trust key of the config the way an install that kept the link spelling wrote them, and adds one entry of the user's own under that spelling.
  const asOldInstallWrote = (link: string): { userKey: string } => {
    const file = path.join(codexHome, 'config.toml')
    const real = fs.realpathSync.native(codexHome)
    const config = parse(fs.readFileSync(file, 'utf8')) as { hooks: { state: Record<string, { trusted_hash?: string }> } }
    const moved: Record<string, { trusted_hash?: string }> = {}
    for (const [key, value] of Object.entries(config.hooks.state)) moved[key.replace(real, link)] = value
    const userKey = `${path.join(link, 'config.toml')}:pre_tool_use:40:0`
    moved[userKey] = { trusted_hash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' }
    config.hooks.state = moved
    fs.writeFileSync(file, stringify(config))
    return { userKey }
  }

  it('install keys the trust under the real path', () => {
    const link = linkTo()
    process.env['CODEX_HOME'] = link
    installCodex()
    const real = fs.realpathSync.native(codexHome)
    const keys = Object.keys(stateOf())
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(key.startsWith(`${path.join(real, 'config.toml')}:`), key).toBe(true)
  })

  // Provenance: HAND-DERIVED. The wanted rule is that a file path keeps the spelling the user gave and only a trust key takes the real one.
  it('names its files by the spelling given, and still finds its own install', () => {
    const link = linkTo()
    process.env['CODEX_HOME'] = link
    installCodex()
    expect(codexHomeDir()).toBe(link)
    expect(codexConfigPath()).toBe(path.join(link, 'config.toml'))
    expect(codexHookScriptPath().startsWith(link)).toBe(true)
    expect(isCodexInstalled()).toBe(true)
  })

  it('keys the trust under the real path before the home exists', () => {
    const link = linkTo()
    process.env['CODEX_HOME'] = path.join(link, 'fresh')
    installCodex()
    const config = parse(fs.readFileSync(path.join(codexHome, 'fresh', 'config.toml'), 'utf8')) as { hooks?: { state?: Record<string, unknown> } }
    const keys = Object.keys(config.hooks?.state ?? {})
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(key.startsWith(`${path.join(fs.realpathSync.native(codexHome), 'fresh', 'config.toml')}:`), key).toBe(true)
  })

  it('a reinstall removes the keys an older install left under the link and keeps the user\'s own', () => {
    const link = linkTo()
    process.env['CODEX_HOME'] = codexHome
    installCodex()
    const { userKey } = asOldInstallWrote(link)
    process.env['CODEX_HOME'] = link
    installCodex()
    const keys = Object.keys(stateOf())
    expect(keys.filter((k) => k.startsWith(`${path.join(link, 'config.toml')}:`) && k !== userKey)).toEqual([])
    expect(keys).toContain(userKey)
    expect(keys.some((k) => k.startsWith(`${path.join(fs.realpathSync.native(codexHome), 'config.toml')}:`))).toBe(true)
  })

  it('an uninstall after an install by the old spelling leaves no key of ours', () => {
    const link = linkTo()
    process.env['CODEX_HOME'] = codexHome
    installCodex()
    const { userKey } = asOldInstallWrote(link)
    process.env['CODEX_HOME'] = link
    uninstallCodex()
    expect(Object.keys(stateOf())).toEqual([userKey])
  })
})

// Provenance: FORMAT-DERIVED from https://developers.openai.com/codex/guides/agents-md, which says Codex reads AGENTS.override.md in place of AGENTS.md in the same directory (the order src/host_file_limits.ts also uses).
describe('an AGENTS.override.md in the Codex home', () => {
  const overridePath = (): string => path.join(codexHome, 'AGENTS.override.md')

  it('is named in the install result, and left byte for byte as it was', () => {
    process.env['CODEX_HOME'] = codexHome
    fs.writeFileSync(overridePath(), 'my own rules\n')
    const result = installCodex()
    expect(result.agentsOverridePath).toBe(overridePath())
    expect(fs.readFileSync(overridePath(), 'utf8')).toBe('my own rules\n')
  })

  it.each([['', 'empty'], ['  \n\t\n', 'blank']])('is not named when it is %j (%s)', (text) => {
    process.env['CODEX_HOME'] = codexHome
    fs.writeFileSync(overridePath(), text)
    expect(installCodex().agentsOverridePath).toBeNull()
  })

  it('is not named when there is none', () => {
    process.env['CODEX_HOME'] = codexHome
    expect(installCodex().agentsOverridePath).toBeNull()
  })
})
