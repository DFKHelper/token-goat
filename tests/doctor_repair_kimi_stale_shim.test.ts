/** A Kimi Code shim whose body differs from the shipped one is rewritten by doctor --repair, as it is for the other hosts. Provenance: HAND-DERIVED from installKimi, which writes KIMI_HOOK_SCRIPT to kimiHookScriptPath(). */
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
import { KIMI_HOOK_SCRIPT } from '../src/bridges/kimi.js'
import { installKimi, kimiHookScriptPath } from '../src/bridges/kimi_install.js'

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'TOKEN_GOAT_NATIVE_HOOKS'] as const

let sandbox: string
let project: string
let savedCwd: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-kimi-'))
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

describe('repairHarnessHooks with a Kimi Code shim', () => {
  it('rewrites a non-empty shim whose body is stale', () => {
    installKimi()
    const shim = kimiHookScriptPath()
    fs.writeFileSync(shim, '// stale shim\n')

    const result = repairHarnessHooks(project)

    expect(result.errors).toEqual([])
    expect(result.repairs).toContain('Repaired Kimi Code hooks and shim')
    expect(fs.readFileSync(shim, 'utf8')).toBe(KIMI_HOOK_SCRIPT)
  })

  it('leaves a current shim alone', () => {
    installKimi()

    const result = repairHarnessHooks(project)

    expect(result.repairs.filter((r) => r.includes('Kimi'))).toEqual([])
  })
})
