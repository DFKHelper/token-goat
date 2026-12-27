import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- wrap homedir (delegating to the real implementation by default) so each test below can point `~` at an isolated temp dir instead of touching the real `~/.config/opencode/` or `%APPDATA%\opencode\` (mirrors the pattern in install_pi.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import {
  installOpencode,
  isOpencodeInstalled,
  isOpencodeRewriteDue,
  opencodeEntrySidecarPath,
  opencodePluginPath,
  uninstallOpencode,
} from '../src/bridges/opencode_install.js'
import { OPENCODE_PLUGIN_SCRIPT } from '../src/bridges/opencode.js'
import { HOOK_EVENTS } from '../src/types.js'

const setPlatform = (p: string): void => {
  Object.defineProperty(process, 'platform', { value: p, configurable: true })
}

let TMP: string
let realPlatform: string
let origAppData: string | undefined
let origXdgConfigHome: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-opencode-install-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(path.join(TMP, 'home'))

  realPlatform = process.platform
  origAppData = process.env['APPDATA']
  origXdgConfigHome = process.env['XDG_CONFIG_HOME']
  // Always sandbox APPDATA into TMP by default, regardless of host platform: on Windows, install and uninstall remove the plugin an older token-goat wrote under %APPDATA%\opencode\, so without this they would reach the developer's real one.
  process.env['APPDATA'] = path.join(TMP, 'appdata')
  // Sandbox XDG_CONFIG_HOME off by default too, so the ~/.config fallback tests exercise the actual fallback branch instead of a developer's real override.
  delete process.env['XDG_CONFIG_HOME']
})

afterEach(() => {
  setPlatform(realPlatform)
  if (origAppData === undefined) {
    delete process.env['APPDATA']
  } else {
    process.env['APPDATA'] = origAppData
  }
  if (origXdgConfigHome === undefined) {
    delete process.env['XDG_CONFIG_HOME']
  } else {
    process.env['XDG_CONFIG_HOME'] = origXdgConfigHome
  }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('opencodePluginPath', () => {
  it('resolves under ~/.config/opencode/plugins on non-Windows', () => {
    setPlatform('linux')
    expect(opencodePluginPath()).toBe(
      path.join(TMP, 'home', '.config', 'opencode', 'plugins', 'token-goat.ts'),
    )
  })

  // Regression: opencode resolves its plugin root via Global.Path.config, which uses the xdg-basedir package and honors XDG_CONFIG_HOME on macOS/Linux. token-goat's installer used to hardcode ~/.config unconditionally, so a user with XDG_CONFIG_HOME set would have the plugin written somewhere opencode never looks.
  it('resolves under $XDG_CONFIG_HOME/opencode/plugins on non-Windows when set', () => {
    setPlatform('linux')
    process.env['XDG_CONFIG_HOME'] = path.join(TMP, 'xdg-config')
    expect(opencodePluginPath()).toBe(
      path.join(TMP, 'xdg-config', 'opencode', 'plugins', 'token-goat.ts'),
    )
  })

  it('falls back to ~/.config on non-Windows when XDG_CONFIG_HOME is blank', () => {
    setPlatform('linux')
    process.env['XDG_CONFIG_HOME'] = '   '
    expect(opencodePluginPath()).toBe(
      path.join(TMP, 'home', '.config', 'opencode', 'plugins', 'token-goat.ts'),
    )
  })

  // Regression: the Windows branch returned %APPDATA%, on the belief that xdg-basedir maps xdgConfig there. It does not: xdg-basedir has no Windows case, so opencode reads XDG_CONFIG_HOME or ~/.config on every platform, and a plugin under %APPDATA% was never loaded. CAPTURE (Windows 11, opencode 1.18.16, `opencode debug paths`): `config C:\Users\<user>\.config\opencode` with no override and with APPDATA pointed at a temp folder; `config <tmp>\xc\opencode` with XDG_CONFIG_HOME=<tmp>\xc.
  it('resolves under ~/.config/opencode/plugins on Windows, not %APPDATA%', () => {
    setPlatform('win32')
    process.env['APPDATA'] = path.join(TMP, 'appdata')
    expect(opencodePluginPath()).toBe(
      path.join(TMP, 'home', '.config', 'opencode', 'plugins', 'token-goat.ts'),
    )
  })

  it('resolves under $XDG_CONFIG_HOME/opencode/plugins on Windows when set', () => {
    setPlatform('win32')
    process.env['XDG_CONFIG_HOME'] = path.join(TMP, 'xdg-config')
    expect(opencodePluginPath()).toBe(
      path.join(TMP, 'xdg-config', 'opencode', 'plugins', 'token-goat.ts'),
    )
  })
})

describe('the plugin an older token-goat wrote under %APPDATA% on Windows', () => {
  const legacyDir = (): string => path.join(TMP, 'appdata', 'opencode', 'plugins')
  const plantLegacy = (): void => {
    fs.mkdirSync(legacyDir(), { recursive: true })
    fs.writeFileSync(path.join(legacyDir(), 'token-goat.ts'), OPENCODE_PLUGIN_SCRIPT)
    fs.writeFileSync(path.join(legacyDir(), 'token-goat-entry.json'), '{"entryPath":"x"}\n')
  }
  const legacyLeft = (): string[] => fs.readdirSync(legacyDir())

  it('is removed by install, which writes the plugin where opencode reads it', () => {
    setPlatform('win32')
    plantLegacy()
    const result = installOpencode()
    expect(result.pluginPath).toBe(path.join(TMP, 'home', '.config', 'opencode', 'plugins', 'token-goat.ts'))
    expect(fs.existsSync(result.pluginPath)).toBe(true)
    expect(legacyLeft()).toEqual([])
  })

  it('is removed by uninstall, which reports that it removed something', () => {
    setPlatform('win32')
    plantLegacy()
    expect(uninstallOpencode()).toBe(true)
    expect(legacyLeft()).toEqual([])
  })

  it('does not count as installed, since opencode never loads it', () => {
    setPlatform('win32')
    plantLegacy()
    expect(isOpencodeInstalled()).toBe(false)
  })

  it('is left alone off Windows, where %APPDATA% is not a location token-goat ever wrote to', () => {
    setPlatform('linux')
    plantLegacy()
    installOpencode()
    uninstallOpencode()
    expect(legacyLeft().sort()).toEqual(['token-goat-entry.json', 'token-goat.ts'])
  })
})

describe('when XDG_CONFIG_HOME is the same directory as %APPDATA% on Windows', () => {
  const plant = (): void => {
    process.env['XDG_CONFIG_HOME'] = process.env['APPDATA'] as string
  }

  it('install keeps the plugin it wrote: the legacy path and the current path are one file', () => {
    setPlatform('win32')
    plant()
    const result = installOpencode()
    expect(result.pluginPath).toBe(path.join(TMP, 'appdata', 'opencode', 'plugins', 'token-goat.ts'))
    expect(fs.existsSync(result.pluginPath)).toBe(true)
    expect(fs.existsSync(opencodeEntrySidecarPath())).toBe(true)
  })

  it('install keeps the plugin when the directory is spelled through a symlink', () => {
    setPlatform('win32')
    const real = path.join(TMP, 'appdata')
    const link = path.join(TMP, 'appdata-link')
    fs.mkdirSync(real, { recursive: true })
    fs.symlinkSync(real, link, 'junction')
    process.env['XDG_CONFIG_HOME'] = link
    const result = installOpencode()
    expect(fs.existsSync(result.pluginPath)).toBe(true)
    expect(fs.existsSync(path.join(real, 'opencode', 'plugins', 'token-goat.ts'))).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')('install keeps the plugin when the two paths differ only in case', () => {
    process.env['XDG_CONFIG_HOME'] = (process.env['APPDATA'] as string).toUpperCase()
    const result = installOpencode()
    expect(fs.existsSync(result.pluginPath)).toBe(true)
  })

  it('a different XDG_CONFIG_HOME still gets the legacy copy removed', () => {
    setPlatform('win32')
    process.env['XDG_CONFIG_HOME'] = path.join(TMP, 'elsewhere')
    const legacyDir = path.join(TMP, 'appdata', 'opencode', 'plugins')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'token-goat.ts'), OPENCODE_PLUGIN_SCRIPT)
    installOpencode()
    expect(fs.readdirSync(legacyDir)).toEqual([])
  })
})

describe('installOpencode', () => {
  it('writes the plugin file with the exact embedded template on a fresh install', () => {
    const result = installOpencode()
    expect(result.alreadyInstalled).toBe(false)
    expect(result.pluginPath).toBe(opencodePluginPath())
    expect(fs.existsSync(result.pluginPath)).toBe(true)
    expect(fs.readFileSync(result.pluginPath, 'utf8')).toBe(OPENCODE_PLUGIN_SCRIPT)
    expect(isOpencodeInstalled()).toBe(true)
  })

  it('is idempotent: a second install reports alreadyInstalled and does not alter the file', () => {
    installOpencode()
    const second = installOpencode()
    expect(second.alreadyInstalled).toBe(true)
    expect(fs.readFileSync(second.pluginPath, 'utf8')).toBe(OPENCODE_PLUGIN_SCRIPT)
  })

  it('overwrites a hand-modified file wholesale instead of merging or warning', () => {
    // Design decision (documented in opencode_install.ts): the plugin is a single generated artifact with no merge target -- opencode auto-discovers whatever file sits in its plugins directory, so there is no config file to merge into. install always reconciles it to the current template on any content difference, with no .bak and no confirmation prompt (the same reasoning as installPi/installCodex).
    const p = opencodePluginPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, '// a user hand-edited this file\nexport const TokenGoatPlugin = async () => ({})\n')

    const result = installOpencode()
    expect(result.alreadyInstalled).toBe(false)
    expect(fs.readFileSync(p, 'utf8')).toBe(OPENCODE_PLUGIN_SCRIPT)
    // No backup file left behind for this single-file artifact.
    const siblings = fs.readdirSync(path.dirname(p))
    expect(siblings.some((f) => f.includes('.bak'))).toBe(false)
  })

  it('an installed v1-only plugin file (no default export) is flagged stale by isOpencodeRewriteDue and replaced by the doctor repair call', () => {
    // HAND-DERIVED: the pre-v2 template exported only the named TokenGoatPlugin; cli_doctor_hooks.ts step 10 calls installOpencode() exactly when isOpencodeRewriteDue() is true.
    const p = opencodePluginPath()
    installOpencode()
    fs.writeFileSync(p, 'export const TokenGoatPlugin = async () => ({})\n')
    expect(isOpencodeRewriteDue()).toBe(true)
    expect(installOpencode().alreadyInstalled).toBe(false)
    expect(fs.readFileSync(p, 'utf8')).toBe(OPENCODE_PLUGIN_SCRIPT)
    expect(isOpencodeRewriteDue()).toBe(false)
  })
})

describe('isOpencodeInstalled / uninstallOpencode', () => {
  it('isOpencodeInstalled is false before install, true after', () => {
    expect(isOpencodeInstalled()).toBe(false)
    installOpencode()
    expect(isOpencodeInstalled()).toBe(true)
  })

  it('uninstallOpencode removes the file and returns true', () => {
    const result = installOpencode()
    expect(uninstallOpencode()).toBe(true)
    expect(fs.existsSync(result.pluginPath)).toBe(false)
    expect(isOpencodeInstalled()).toBe(false)
  })

  it('uninstallOpencode returns false when nothing is installed', () => {
    expect(uninstallOpencode()).toBe(false)
  })
})

describe("installOpencode entry-path sidecar (PATH-hardening for the plugin's inner token-goat call)", () => {
  it('writes token-goat-entry.json next to the plugin file, containing the running entry (process.argv[1])', () => {
    expect(process.argv[1]).toBeDefined()
    const result = installOpencode()
    const sidecarPath = opencodeEntrySidecarPath()
    expect(sidecarPath).toBe(path.join(path.dirname(result.pluginPath), 'token-goat-entry.json'))
    expect(fs.existsSync(sidecarPath)).toBe(true)
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as { entryPath: string }
    expect(sidecar.entryPath).toBe(process.argv[1])
  })

  it('uninstallOpencode removes the sidecar along with the plugin file', () => {
    installOpencode()
    expect(fs.existsSync(opencodeEntrySidecarPath())).toBe(true)
    uninstallOpencode()
    expect(fs.existsSync(opencodeEntrySidecarPath())).toBe(false)
    expect(fs.existsSync(opencodePluginPath())).toBe(false)
  })

  it('uninstallOpencode does not throw when no sidecar was ever written (an install predating this fix)', () => {
    installOpencode()
    fs.unlinkSync(opencodeEntrySidecarPath())
    expect(() => uninstallOpencode()).not.toThrow()
    expect(fs.existsSync(opencodePluginPath())).toBe(false)
  })
})

// FORMAT-DERIVED: HOOK_EVENTS in src/types.ts, the event names the token-goat hook command accepts.
describe('OPENCODE_PLUGIN_SCRIPT speaks the real hook protocol', () => {
  it('every callHook(...) event-name literal is a real HOOK_EVENTS member', () => {
    const calls = [...OPENCODE_PLUGIN_SCRIPT.matchAll(/callHook\("([^"]+)"/g)].map((m) => m[1])
    // 3 real call sites in the plugin script: pre_tool_use, post_tool_use, pre_compact.
    expect(calls.length).toBe(3)
    for (const eventName of calls) {
      expect(HOOK_EVENTS as readonly string[]).toContain(eventName)
    }
  })

  it('excludes glob from PRE_HOOK_TOOLS, since no pre_tool_use handler exists for it', () => {
    const match = /const PRE_HOOK_TOOLS = new Set\(\[([^\]]+)\]\)/.exec(OPENCODE_PLUGIN_SCRIPT)
    expect(match).not.toBeNull()
    expect(match?.[1]).not.toMatch(/"glob"/)
  })

  // Regression: callHook's inner spawnSync("token-goat", [...]) depended on PATH resolution with no shell:true -- on Windows, a global npm install resolves "token-goat" to a .cmd/.ps1 shim, which spawnSync cannot exec without shell: true, so every hook call silently failed (r.error set, callHook returning null). resolveEntryPath() reads an install-time sidecar (see installOpencode in opencode_install.ts) so callHook can invoke the real token-goat entry directly via process.execPath instead, mirroring pi.ts's identical fix.
  it('reads the baked entry path via resolveEntryPath() before falling back to a bare PATH-resolved "token-goat"', () => {
    expect(OPENCODE_PLUGIN_SCRIPT).toMatch(/function resolveEntryPath\(\)/)
    expect(OPENCODE_PLUGIN_SCRIPT).toMatch(/token-goat-entry\.json/)
    // The spawnSync fallback now lives in callHookViaSpawn -- callHook itself tries the in-process hook lib (resolveRelayInProcess) first, only calling callHookViaSpawn when that's unavailable. See the "in-process hook call" describe block below for coverage of the in-process path taking priority and never spawning a process.
    const callHookMatch = /function runHookSpawn\([\s\S]*?\n\}/.exec(OPENCODE_PLUGIN_SCRIPT)
    expect(callHookMatch).not.toBeNull()
    const body = callHookMatch?.[0] ?? ''
    // The routing lives in callHookViaSpawn: entry first, then PATH, each through runHookSpawn.
    const route = /function callHookViaSpawn\([\s\S]*?\n\}/.exec(OPENCODE_PLUGIN_SCRIPT)?.[0] ?? ''
    expect(route).toMatch(/resolveEntryPath\(\)/)
    expect(route).toMatch(/runHookSpawn\(entryPath, event, payload, spent, deadlineAt\)/)
    expect(route).toMatch(/runHookSpawn\(undefined, event, payload, spentNow, deadlineAt\)/)
    expect(body).toMatch(/spawnSync\(process\.execPath, \[entryPath, "hook", event\]/)
    expect(body).toMatch(/spawnSync\("token-goat hook "/)
  })

  it('fallback spawnSync uses shell:true so it resolves .cmd shims on Windows', () => {
    const callHookMatch = /function runHookSpawn\([\s\S]*?\n\}/.exec(OPENCODE_PLUGIN_SCRIPT)
    expect(callHookMatch).not.toBeNull()
    const body = callHookMatch?.[0] ?? ''
    const fallbackMatch = /: spawnSync\("token-goat hook "[\s\S]*?\}\)/.exec(body)
    expect(fallbackMatch).not.toBeNull()
    const fallbackBlock = fallbackMatch?.[0] ?? ''
    expect(fallbackBlock).toContain('shell: true')
    expect(fallbackBlock).toContain('token-goat hook')
  })
})
