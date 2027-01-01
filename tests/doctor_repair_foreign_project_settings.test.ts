/** A project settings file another person committed is not repaired: it is left byte for byte, with one notice naming it. Provenance: HAND-DERIVED from installHooks, which writes the real project settings; the foreign file is that output with the shim path swapped for one under a root this machine does not have, which is what a colleague's checked-in settings name. */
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

import { recordCreatedConfig, takeCreatedConfig } from '../src/bridges/created_configs.js'
import { copilotCliConfigPath, installCopilotCli, wiredCopilotHookWords } from '../src/bridges/copilot_cli_install.js'
import { repairHarnessHooks } from '../src/cli_doctor_hooks.js'
import { claudeHookScriptPath, installHooks, settingsPath } from '../src/install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'TOKEN_GOAT_NATIVE_HOOKS'] as const

let sandbox: string
let home: string
let project: string
let savedCwd: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-foreign-'))
  home = path.join(sandbox, 'home')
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

/** The project settings an install wrote, with this machine's shim path replaced by `shimPath` in every entry. */
function projectSettingsNaming(shimPath: string): { file: string; bytes: string } {
  installHooks('project')
  const file = settingsPath('project')
  const escaped = (p: string): string => JSON.stringify(p).slice(1, -1)
  const bytes = fs.readFileSync(file, 'utf8').split(escaped(claudeHookScriptPath())).join(escaped(shimPath))
  expect(bytes, 'the install named the shim path this row replaces').toContain(escaped(shimPath))
  fs.writeFileSync(file, bytes)
  return { file, bytes }
}

const FOREIGN_SHIM = path.join(path.parse(os.tmpdir()).root, 'colleague-box', '.token-goat', 'hooks', 'token-goat-shim.cjs')

describe('repairHarnessHooks and a project settings file of someone else', () => {
  it('leaves a file we did not create and that names no launcher of this machine, with one notice', () => {
    const { file, bytes } = projectSettingsNaming(FOREIGN_SHIM)
    takeCreatedConfig(file)

    const result = repairHarnessHooks(project)

    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    expect(result.repairs.filter((r) => r.includes('Claude Code (project)'))).toEqual([])
    expect(result.notices.filter((n) => n.includes(file))).toHaveLength(1)
  })

  it('still repairs a file we created, whatever launcher it names', () => {
    const { file, bytes } = projectSettingsNaming(FOREIGN_SHIM)
    recordCreatedConfig(file)

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain('Repaired Claude Code (project) hooks and shim')
    expect(fs.readFileSync(file, 'utf8')).not.toBe(bytes)
    expect(result.notices).toEqual([])
  })

  it('still repairs a file that names this machine\'s launcher with an old path', () => {
    const { file, bytes } = projectSettingsNaming(path.join(home, '.token-goat', 'old-hooks', 'token-goat-shim.cjs'))
    takeCreatedConfig(file)

    const result = repairHarnessHooks(project)

    expect(result.repairs).toContain('Repaired Claude Code (project) hooks and shim')
    expect(fs.readFileSync(file, 'utf8')).not.toBe(bytes)
    expect(result.notices).toEqual([])
  })
})

describe('repairHarnessHooks and a Copilot CLI project hook file of someone else', () => {
  it('leaves a hook file we did not create and that names no launcher of this machine, with one notice', () => {
    const local = { local: true, projectRoot: project }
    installCopilotCli(local)
    const file = copilotCliConfigPath(local)
    const words = wiredCopilotHookWords(local).flatMap((e) => e.words).filter((w) => w.endsWith('token-goat-shim.cjs'))
    expect(words.length, 'the install wired the shim').toBeGreaterThan(0)
    const escaped = (p: string): string => JSON.stringify(p).slice(1, -1)
    const bytes = fs.readFileSync(file, 'utf8').split(escaped(words[0] as string)).join(escaped(FOREIGN_SHIM))
    fs.writeFileSync(file, bytes)
    takeCreatedConfig(file)

    const result = repairHarnessHooks(project)

    expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    expect(result.repairs.filter((r) => r.includes('Copilot CLI (project)'))).toEqual([])
    expect(result.notices.filter((n) => n.includes(file))).toHaveLength(1)
  })
})
