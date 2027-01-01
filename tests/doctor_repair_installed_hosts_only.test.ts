/** A repair restores only what is installed: a VS Code only hooks file stays VS Code only, and a leftover shim alone wires no host. Provenance: HAND-DERIVED from the install functions, which write the owner record, shim and config these rows inspect; the installs run for real against a scratch home. */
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

import { repairHarnessHooks } from '../src/cli_doctor_hooks.js'
import { COPILOT_INSTRUCTIONS_BEGIN, installCopilotCli, copilotCliConfigPath, copilotCliHooksDir, copilotCliInstructionsPath, copilotCliScriptPath } from '../src/bridges/copilot_cli_install.js'
import { readCopilotHooksOwners } from '../src/bridges/copilot_hooks_owners.js'
import { installVscode } from '../src/bridges/vscode_install.js'
import { codexConfigPath, codexHookScriptPath, installCodex } from '../src/bridges/codex_install.js'
import { grokConfigPath, grokHookScriptPath } from '../src/bridges/grok_install.js'
import { kimiConfigPath, kimiHookScriptPath } from '../src/bridges/kimi_install.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { GROK_HOOK_SCRIPT } from '../src/bridges/grok.js'
import { KIMI_HOOK_SCRIPT } from '../src/bridges/kimi.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'TOKEN_GOAT_NATIVE_HOOKS'] as const

let sandbox: string
let project: string
let savedCwd: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-hosts-'))
  const home = path.join(sandbox, 'home')
  project = path.join(sandbox, 'proj')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  vi.mocked(os.homedir).mockReturnValue(home)
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  Object.assign(process.env, {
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

describe('a repair after a VS Code only install', () => {
  it('keeps the user-scope hooks file VS Code only', () => {
    installVscode({ project: false })
    const dir = copilotCliHooksDir()
    fs.writeFileSync(copilotCliScriptPath(), '// stale shim\n')

    const result = repairHarnessHooks(project)

    expect(result.errors).toEqual([])
    expect([...readCopilotHooksOwners(dir)]).toEqual(['vscode'])
    expect(fs.readFileSync(copilotCliScriptPath(), 'utf8')).not.toContain('stale shim')
    expect(fs.existsSync(copilotCliInstructionsPath()) ? fs.readFileSync(copilotCliInstructionsPath(), 'utf8') : '').not.toContain(COPILOT_INSTRUCTIONS_BEGIN)
  })

  it('keeps the project-scope hooks file VS Code only', () => {
    installVscode({ project: true, projectRoot: project })
    const scope = { local: true, projectRoot: project }
    fs.writeFileSync(copilotCliScriptPath(scope), '// stale shim\n')

    const result = repairHarnessHooks(project)

    expect(result.errors).toEqual([])
    expect([...readCopilotHooksOwners(copilotCliHooksDir(scope))]).toEqual(['vscode'])
    expect(fs.readFileSync(copilotCliScriptPath(scope), 'utf8')).not.toContain('stale shim')
    expect(fs.existsSync(copilotCliInstructionsPath(scope)) ? fs.readFileSync(copilotCliInstructionsPath(scope), 'utf8') : '').not.toContain(COPILOT_INSTRUCTIONS_BEGIN)
  })

  it('still gives an install owned by both the full repair', () => {
    installCopilotCli()
    installVscode({ project: false })
    fs.writeFileSync(copilotCliScriptPath(), '// stale shim\n')
    fs.rmSync(copilotCliInstructionsPath())

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain('Repaired Copilot CLI (user) hooks and shim')
    expect([...readCopilotHooksOwners(copilotCliHooksDir())].sort()).toEqual(['copilot', 'vscode'])
    expect(fs.existsSync(copilotCliInstructionsPath())).toBe(true)
  })

  it('still repairs an old install with no owner record as a Copilot CLI install', () => {
    installCopilotCli()
    fs.rmSync(path.join(copilotCliHooksDir(), 'token-goat.owners'), { force: true })
    fs.writeFileSync(copilotCliScriptPath(), '// stale shim\n')

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain('Repaired Copilot CLI (user) hooks and shim')
    expect(fs.readFileSync(copilotCliScriptPath(), 'utf8')).not.toContain('stale shim')
  })
})

describe('a repair with only a leftover shim', () => {
  const hosts = [
    { name: 'Copilot CLI', shim: () => copilotCliScriptPath(), config: () => copilotCliConfigPath(), script: undefined },
    { name: 'Codex', shim: () => codexHookScriptPath(), config: () => codexConfigPath(), script: CODEX_HOOK_SCRIPT },
    { name: 'Grok', shim: () => grokHookScriptPath(), config: () => grokConfigPath(), script: GROK_HOOK_SCRIPT },
    { name: 'Kimi', shim: () => kimiHookScriptPath(), config: () => kimiConfigPath(), script: KIMI_HOOK_SCRIPT },
  ]
  for (const host of hosts) {
    it(`refreshes the ${host.name} shim and wires nothing`, () => {
      fs.mkdirSync(path.dirname(host.shim()), { recursive: true })
      fs.writeFileSync(host.shim(), '// stale shim\n')

      const result = repairHarnessHooks(project)

      expect(result.errors).toEqual([])
      expect(fs.existsSync(host.config())).toBe(false)
      expect(result.repairs.filter((r) => r.startsWith('Repaired') && r.includes(host.name))).toEqual([])
      if (host.script !== undefined) expect(fs.readFileSync(host.shim(), 'utf8').replace(/\r\n/g, '\n')).toBe(host.script.replace(/\r\n/g, '\n'))
    })
  }

  it('still restores a Codex shim that a wired entry names', () => {
    installCodex()
    fs.rmSync(codexHookScriptPath())

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain('Repaired Codex CLI hooks and shim')
    expect(fs.existsSync(codexHookScriptPath())).toBe(true)
  })
})
