/** A stale Hermes shim or plugin is refreshed by repairHarnessHooks; doctor warns on stale text. */
// Provenance: HAND-DERIVED. The stale text is a sentinel; the expected text is read back from installHermes.
import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeFs from 'node:fs'
import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof NodeFs>()
  return {
    ...original,
    readFileSync: vi.fn((...args: Parameters<typeof original.readFileSync>) => original.readFileSync(...args)),
  }
})

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { checkHermesIntegration } from '../src/cli_doctor_platforms.js'
import { repairHarnessHooks } from '../src/cli_doctor_hooks.js'
import { HERMES_HOOK_SCRIPT } from '../src/bridges/hermes.js'
import { hermesStatus, installHermes } from '../src/bridges/hermes_install.js'

const ENV_KEYS = ['HERMES_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'TOKEN_GOAT_NATIVE_HOOKS'] as const
const STALE = '#!/usr/bin/env node\n// stale shim from an older build\n'
const REPAIR_LINE = 'Repaired Hermes Agent shim and plugin'

let sandbox: string
let project: string
let savedCwd: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-refresh-'))
  const home = path.join(sandbox, 'home')
  project = path.join(sandbox, 'proj')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  vi.mocked(os.homedir).mockReturnValue(home)
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  Object.assign(process.env, {
    HERMES_HOME: path.join(home, '.hermes'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    COPILOT_HOME: path.join(home, '.copilot'),
    KIMI_CODE_HOME: path.join(home, '.kimi-code'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TOKEN_GOAT_NATIVE_HOOKS: '0',
  })
  savedCwd = process.cwd()
  process.chdir(project)
})

afterEach(() => {
  process.chdir(savedCwd)
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.mocked(os.homedir).mockReset()
  fs.rmSync(sandbox, { recursive: true, force: true })
})

describe('an upgrade refreshes a Hermes shim and plugin left by an older build', () => {
  it('rewrites a stale shim to this build text and reports the repair', () => {
    installHermes()
    const shimPath = hermesStatus().shimPath
    fs.writeFileSync(shimPath, STALE)

    const result = repairHarnessHooks(project)

    expect(result.errors).toEqual([])
    expect(result.repairs).toContain(REPAIR_LINE)
    expect(fs.readFileSync(shimPath, 'utf-8')).toBe(HERMES_HOOK_SCRIPT)
  })

  it('rewrites a stale plugin __init__.py and reports filesCurrent again', () => {
    installHermes()
    const status = hermesStatus()
    fs.writeFileSync(status.pluginDir + '/__init__.py', '# stale plugin\n')

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain(REPAIR_LINE)
    expect(hermesStatus().filesCurrent).toBe(true)
  })

  it('leaves a current Hermes install alone and reports no Hermes repair', () => {
    installHermes()

    const result = repairHarnessHooks(project)

    expect(result.repairs).not.toContain(REPAIR_LINE)
    expect(result.errors).toEqual([])
  })

  it('adds no Hermes integration when none is installed', () => {
    const result = repairHarnessHooks(project)

    expect(result.repairs).not.toContain(REPAIR_LINE)
    expect(fs.existsSync(hermesStatus().shimPath)).toBe(false)
  })

  it('a plugin whose only difference is its node and entry pins is still current', () => {
    installHermes()
    const initPath = path.join(hermesStatus().pluginDir, '__init__.py')
    const pinned = fs.readFileSync(initPath, 'utf-8')
    const repinned = pinned
      .replace(/^PINNED_NODE = .*$/m, 'PINNED_NODE = "/other/node"')
      .replace(/^PINNED_ENTRY = .*$/m, 'PINNED_ENTRY = "/other/build/token-goat.mjs"')
    expect(repinned).not.toBe(pinned)
    fs.writeFileSync(initPath, repinned)

    expect(hermesStatus().filesCurrent).toBe(true)
  })

  it('repair leaves a stale shim alone unless hooks, plugin enablement and both files are all present', () => {
    installHermes()
    const { configPath, shimPath, pluginDir } = hermesStatus()
    fs.writeFileSync(configPath, '# my own config\nmodel: x\n')
    fs.rmSync(pluginDir, { recursive: true, force: true })
    fs.writeFileSync(shimPath, STALE)

    const result = repairHarnessHooks(project)

    expect(result.repairs).not.toContain(REPAIR_LINE)
    expect(fs.readFileSync(shimPath, 'utf-8')).toBe(STALE)
    expect(fs.existsSync(pluginDir)).toBe(false)
  })

  it('an oversized plugin file reads as not current and is never read whole', () => {
    installHermes()
    const initPath = path.join(hermesStatus().pluginDir, '__init__.py')
    fs.writeFileSync(initPath, 'x'.repeat(2 * 1024 * 1024))
    vi.mocked(fs.readFileSync).mockClear()

    expect(hermesStatus().filesCurrent).toBe(false)
    expect(vi.mocked(fs.readFileSync)).not.toHaveBeenCalledWith(initPath, 'utf-8')
  })

  it('repair rewrites a stale shim and leaves config.yaml as the user wrote it', () => {
    installHermes()
    const { configPath, shimPath } = hermesStatus()
    const userConfig = fs.readFileSync(configPath, 'utf-8') + '# my own config\nmodel: x\n'
    fs.writeFileSync(configPath, userConfig)
    fs.writeFileSync(shimPath, STALE)

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain(REPAIR_LINE)
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(userConfig)
  })

  it('a config.yaml that does not parse makes repair skip Hermes silently and doctor still reports it', () => {
    installHermes()
    const { configPath } = hermesStatus()
    fs.writeFileSync(configPath, 'plugins: [\n')

    const result = repairHarnessHooks(project)

    expect(result.errors).toEqual([])
    expect(checkHermesIntegration()?.status).toBe('warn')
  })
})

describe('doctor warns when a Hermes shim or plugin text differs from this build', () => {
  it('warns naming token-goat install --hermes when the shim text is stale', () => {
    installHermes()
    fs.writeFileSync(hermesStatus().shimPath, STALE)

    const result = checkHermesIntegration(() => hermesStatus())

    expect(result?.status).toBe('warn')
    expect(result?.message).toMatch(/differ from this build/)
    expect(result?.message).toContain('token-goat install --hermes')
  })

  it('reports ok when the installed text matches this build', () => {
    installHermes()

    expect(checkHermesIntegration(() => hermesStatus())?.status).toBe('ok')
  })
})
