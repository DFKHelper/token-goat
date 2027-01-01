/** Codex trusts a hook by its position in config.toml, so a group added ahead of ours leaves ours untrusted at its new position; `doctor --repair` must trust ours again and never a foreign hook. Provenance: TEST. The home is pinned under a temp dir; the foreign group and its command are test-authored, standing in for a user hook. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse, stringify } from 'smol-toml'

import '../src/relay.js'
import { repairHarnessHooks } from '../src/cli_doctor_hooks.js'
import { codexConfigPath, computeCodexHookHash, installCodex, isCodexInstalled } from '../src/bridges/codex_install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME'] as const

interface Shape {
  hooks: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command: string }> }>; state?: Record<string, { trusted_hash?: string }> }
}

let TMP: string
let origCwd: string
let origArgv1: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-codex-trust-'))
  origCwd = process.cwd()
  origArgv1 = process.argv[1] ?? ''
  const home = path.join(TMP, 'home')
  fs.mkdirSync(home, { recursive: true })
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    COPILOT_HOME: path.join(home, '.copilot'),
    KIMI_CODE_HOME: path.join(home, '.kimi-code'),
  })
  delete process.env['XDG_CONFIG_HOME']
  process.chdir(TMP)
  const entry = path.join(TMP, 'global', 'token-goat', 'dist', 'token-goat.mjs')
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  fs.writeFileSync(entry, '// global build\n')
  process.argv[1] = entry
})

afterEach(() => {
  process.argv[1] = origArgv1
  process.chdir(origCwd)
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('repairHarnessHooks trusts moved Codex hooks again', () => {
  it('trusts ours at the new position after a foreign group moved them, and never trusts the foreign hook', () => {
    installCodex()
    const cfg = codexConfigPath()
    const shape = parse(fs.readFileSync(cfg, 'utf8')) as unknown as Shape
    shape.hooks.PreToolUse = [{ matcher: 'user-tool', hooks: [{ command: 'echo mine' }] }, ...(shape.hooks.PreToolUse ?? [])]
    fs.writeFileSync(cfg, stringify(shape as unknown as Record<string, unknown>))
    expect(isCodexInstalled()).toBe(false)

    const result = repairHarnessHooks(TMP)

    expect(result.errors).toEqual([])
    expect(result.repairs).toContain('Repaired Codex CLI hooks and shim')
    expect(isCodexInstalled()).toBe(true)
    const after = parse(fs.readFileSync(cfg, 'utf8')) as unknown as Shape
    const foreignHash = computeCodexHookHash('pre_tool_use', 'echo mine', 'user-tool')
    expect(Object.values(after.hooks.state ?? {}).some((entry) => entry.trusted_hash === foreignHash)).toBe(false)
  })

  it('leaves a trusted install alone', () => {
    installCodex()
    expect(repairHarnessHooks(TMP).repairs).toEqual([])
  })

  // Provenance: HAND-DERIVED. A Codex home reached through a link is the case a user with a linked home folder is in; the test makes its own link so every machine runs it.
  it('leaves a trusted install alone when the Codex home is reached through a link', () => {
    const real = path.join(TMP, 'real-codex')
    const link = path.join(TMP, 'linked-codex')
    fs.mkdirSync(real, { recursive: true })
    fs.symlinkSync(real, link, 'junction')
    // The folder under the link does not exist yet, so the install starts with the given spelling and ends with the real one.
    process.env['CODEX_HOME'] = path.join(link, 'fresh')
    installCodex()
    expect(isCodexInstalled()).toBe(true)
    expect(repairHarnessHooks(TMP).repairs).toEqual([])
    expect(repairHarnessHooks(TMP).repairs).toEqual([])
  })
})
