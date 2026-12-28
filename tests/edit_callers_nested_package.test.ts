/** The pre-edit callers note counts callers across the whole repository, so a function in a nested package is not reported caller-free when a sibling package calls it. Fixtures are HAND-DERIVED: a monorepo laid out here (a `.git` folder or `.git` file at the top, a package.json in each package) with call sites counted by hand, independent of the code under test. Payload keys are the Claude Code Edit tool input and the Copilot CLI edit tool args, as tests/edit_callers_hint.test.ts builds them. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { indexFileSync } = await import('../src/parser.js')
const { normalizePath } = await import('../src/paths.js')
const { invalidateConfigCache } = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { registerHook } = await import('../src/hook_registry.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { runAdapter } = await import('../src/hook_adapters.js')
const { relayInProcess } = await import('../src/relay.js')

let root = ''
let seq = 0

function freshName(): string {
  seq++
  return 'zzNp' + seq + 'x' + Math.random().toString(36).slice(2, 8)
}

function put(rel: string, text: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(normalizePath(full))
  return full
}

function signature(name: string): string {
  return 'export function ' + name + '(amount: number): number {'
}

/** A monorepo: the definition in packages/a, its only caller in packages/b, each package with its own marker. */
function monorepo(name: string, gitMarker: 'dir' | 'file'): string {
  if (gitMarker === 'dir') fs.mkdirSync(path.join(root, '.git'))
  else fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../elsewhere/.git/worktrees/x\n')
  fs.writeFileSync(path.join(root, 'packages', 'a', 'package.json'), '{}\n')
  fs.writeFileSync(path.join(root, 'packages', 'b', 'package.json'), '{}\n')
  put('packages/b/use.ts', "import { " + name + " } from '../a/lib'\nexport const v = " + name + '(3)\n')
  return put('packages/a/lib.ts', signature(name) + '\n  return amount * 2\n}\n')
}

function claudeEdit(file: string, oldString: string, newString: string) {
  return makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { file_path: file, old_string: oldString, new_string: newString }, raw: { cwd: root }, sessionId: 'edit-callers-nested' })
}

// HAND-DERIVED: Copilot edit args per src/hooks_cli.ts, as tests/edit_callers_hint.test.ts builds them.
async function copilotEditContext(file: string, oldStr: string, newStr: string): Promise<string> {
  const toolArgs = { path: file, old_str: oldStr, new_str: newStr }
  const input = JSON.stringify({ sessionId: 'edit-callers-nested-copilot', workingDirectory: root, toolName: 'edit', toolArgs })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
  expect(result.exit).toBe(0)
  const context = result.stdout === '' ? undefined : (JSON.parse(result.stdout) as { additionalContext?: unknown }).additionalContext
  return typeof context === 'string' ? context : ''
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-editcallers-np-'))
  fs.mkdirSync(path.join(root, 'packages', 'a'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'b'), { recursive: true })
  clearModuleCaches()
  registerHook('pre_tool_use', preWriteRewriteHandler, { toolName: 'Edit' })
  delete process.env['TOKEN_GOAT_EDIT_CALLERS']
  invalidateConfigCache()
})

afterEach(() => {
  invalidateConfigCache()
  clearModuleCaches()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('edit callers hint in a nested package', () => {
  it.each(['dir', 'file'] as const)('Claude Code: counts a caller in a sibling package when .git is a %s', async (gitMarker) => {
    const name = freshName()
    const lib = monorepo(name, gitMarker)
    const out = await preWriteRewriteHandler(claudeEdit(lib, signature(name), 'export function ' + name + '(amount: number, tax: number): number {'))
    expect(out.hookType).toBe('context')
    const text = out.hookType === 'context' ? out.context : ''
    expect(text).toContain('`' + name + '`')
    expect(text).toContain('use.ts:2')
  })

  it.each(['dir', 'file'] as const)('Copilot CLI: counts a caller in a sibling package when .git is a %s', async (gitMarker) => {
    const name = freshName()
    const lib = monorepo(name, gitMarker)
    const text = await copilotEditContext(lib, signature(name), 'export function ' + name + '(amount: number, tax: number): number {')
    expect(text).toContain('`' + name + '`')
    expect(text).toContain('use.ts:2')
  })

  it('still names a caller inside the package when no .git marker exists above it', async () => {
    const name = freshName()
    fs.writeFileSync(path.join(root, 'packages', 'a', 'package.json'), '{}\n')
    put('packages/a/use.ts', "import { " + name + " } from './lib'\nexport const v = " + name + '(3)\n')
    const lib = put('packages/a/lib.ts', signature(name) + '\n  return amount * 2\n}\n')
    const out = await preWriteRewriteHandler(claudeEdit(lib, signature(name), 'export function ' + name + '(amount: number, tax: number): number {'))
    expect(out.hookType).toBe('context')
  })
})
