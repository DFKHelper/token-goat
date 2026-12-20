/** `--harness` value check on the `hook` command, through the built bundle (the shipping path): an unknown value is refused on stderr, the hook still answers `{}` on stdout with exit 0, and every value an installer writes is accepted silently. Provenance: the accepted values are read off their producers, never off the validator. `claudecode`, `codex`, `grok`, `kimi`, `copilot_cli` and `hermes` are the NativeHarness union in src/native_hook.ts (tg-hook's --harness, written through nativeHookFlags for every installer); `vscode` is written by src/bridges/copilot_cli.ts (the Copilot CLI bridge's hook line); `qwen` by src/bridges/qwen_install.ts; `antigravity` by src/bridges/antigravity_install.ts (SHIM_MARKER). All FORMAT-DERIVED. The payload is HAND-DERIVED: a PreToolUse Glob that matches nothing, so the relay answers `{}` with no diagnostic on stderr. */

import * as fs from 'node:fs'

import { afterEach, describe, expect, it } from 'vitest'

import { makeBundleProject, runBundle, type BundleProject } from './helpers/bundle.js'

const INSTALLER_WRITTEN_VALUES: Array<[value: string, writer: string]> = [
  ['claudecode', 'native tg-hook, Claude Code shim (src/native_hook.ts NativeHarness)'],
  ['copilot_cli', 'native tg-hook, Copilot CLI shim (src/native_hook.ts NativeHarness)'],
  ['codex', 'native tg-hook (src/native_hook.ts NativeHarness)'],
  ['grok', 'native tg-hook (src/native_hook.ts NativeHarness)'],
  ['kimi', 'native tg-hook (src/native_hook.ts NativeHarness)'],
  ['hermes', 'native tg-hook (src/native_hook.ts NativeHarness)'],
  ['vscode', 'Copilot CLI bridge hook line (src/bridges/copilot_cli.ts)'],
  ['qwen', 'Qwen Code install (src/bridges/qwen_install.ts)'],
  ['antigravity', 'Antigravity install (src/bridges/antigravity_install.ts SHIM_MARKER)'],
]

describe('hook --harness value check, through the built bundle', () => {
  let box: BundleProject | undefined

  afterEach(() => {
    if (box !== undefined) fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 3 })
    box = undefined
  })

  function runHook(harnessArgs: string[]): { status: number | null; stdout: string; stderr: string } {
    box = makeBundleProject('tg-harness-flag-')
    const env = { ...box.env }
    delete env['TOKEN_GOAT_HARNESS_OVERRIDE']
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'harness-flag-refusal', cwd: box.project, tool_name: 'Glob', tool_input: { pattern: '*.nomatch' } })
    return runBundle(['hook', 'pre_tool_use', ...harnessArgs], { cwd: box.project, env, input, timeout: 60000 })
  }

  it.each(INSTALLER_WRITTEN_VALUES)('accepts %s silently (%s)', (value) => {
    const res = runHook(['--harness', value])
    expect(res.status, `hook stderr: ${res.stderr}`).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(res.stderr).toBe('')
  })

  // HAND-DERIVED: case and space variants; detectHarness lowercases and trims (src/bridges/registry.ts:48).
  it.each([[' codex '], ['Codex'], ['COPILOT_CLI']])('accepts the case and space variant %j silently', (value) => {
    const res = runHook(['--harness', value])
    expect(res.status, `hook stderr: ${res.stderr}`).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(res.stderr).toBe('')
  })

  it('accepts the --harness=<value> spelling of an installer value silently', () => {
    const res = runHook(['--harness=copilot_cli'])
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(res.stderr).toBe('')
  })

  it.each([['copilot'], ['claude_code'], ['--harness=copilot']])('refuses %s on stderr and still answers {} with exit 0', (value) => {
    const res = runHook(value.startsWith('--harness=') ? [value] : ['--harness', value])
    expect(res.status, `hook stderr: ${res.stderr}`).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(res.stderr).toMatch(/^token-goat: /)
    expect(res.stderr).toContain(value.replace(/^--harness=/, ''))
    for (const [valid] of INSTALLER_WRITTEN_VALUES) expect(res.stderr).toContain(valid)
  })

  it('prints nothing on stderr when no --harness is given', () => {
    const res = runHook([])
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(res.stderr).toBe('')
  })
})
