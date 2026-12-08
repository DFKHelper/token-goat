/** Pre-edit pointer at the owning CLAUDE.arch.md heading, through the real handler and the Copilot adapter. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')
const { runAdapter } = await import('../src/hook_adapters.js')
const { relayInProcess } = await import('../src/relay.js')

const POINTER = 'Before changing this file read: token-goat section "CLAUDE.arch.md::Security Boundaries"'
// The same text inside a JSON-encoded hook output, where each quote is escaped.
const POINTER_IN_JSON = JSON.stringify(POINTER).slice(1, -1)
const ARCH_DOC = 'CLAUDE.arch.md'
const WITH_HEADING = '# Architecture\n\n## Security Boundaries\n\nRedaction runs before any write.\n'

let root = ''

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-archowner-'))
  fs.writeFileSync(path.join(root, ARCH_DOC), WITH_HEADING)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function put(rel: string, text: string): string {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  return full
}

function edit(file: string, oldString: string, newString: string, sessionId: string) {
  const toolInput = { file_path: file, old_string: oldString, new_string: newString, replace_all: false }
  return makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput, raw: { cwd: root }, sessionId })
}

// HAND-DERIVED: Copilot CLI edit args (path, old_str, new_str), the shape src/hooks_cli.ts maps to Edit.
async function copilotEdit(file: string, oldStr: string, newStr: string): Promise<string> {
  const toolArgs = { path: file, old_str: oldStr, new_str: newStr }
  const input = JSON.stringify({ sessionId: 'arch-owner-copilot', workingDirectory: root, toolName: 'edit', toolArgs })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
  expect(result.exit).toBe(0)
  const context = result.stdout === '' ? undefined : (JSON.parse(result.stdout) as { additionalContext?: unknown }).additionalContext
  return typeof context === 'string' ? context : ''
}

describe('security-boundary pointer on Edit', () => {
  // No index is built anywhere in this file: the pointer needs the owner table and the doc's existence.
  it('names the owning heading on the first Edit of a mapped path, then stays silent', async () => {
    const file = put('src/secret_redact.ts', 'export const token = 1\n')
    const first = await preWriteRewriteHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-cc'))
    expect(JSON.stringify(first)).toContain(POINTER_IN_JSON)
    const second = await preWriteRewriteHandler(edit(file, 'token = 2', 'token = 3', 'arch-owner-cc'))
    expect(JSON.stringify(second)).not.toContain(POINTER_IN_JSON)
  })

  it('names the owning heading for a Copilot CLI edit of a mapped path', async () => {
    const file = put('src/disk_cache.ts', 'export const cache = 1\n')
    expect(await copilotEdit(file, 'cache = 1', 'cache = 2')).toContain(POINTER)
  })

  it('stays silent for a path the doc does not own', async () => {
    const file = put('src/render_table.ts', 'export const row = 1\n')
    expect(JSON.stringify(await preWriteRewriteHandler(edit(file, 'row = 1', 'row = 2', 'arch-owner-unmapped')))).not.toContain(POINTER_IN_JSON)
  })

  it('names the owning heading when the doc exists without it: existence is the only doc check', async () => {
    // Shown-hint state is process-wide and earlier rows mark it, so load a fresh module graph here.
    vi.resetModules()
    const { preWriteRewriteHandler: freshHandler } = await import('../src/hooks_write.js')
    fs.writeFileSync(path.join(root, ARCH_DOC), '# Architecture\n\n## Other Section\n\nText.\n')
    const file = put('src/secret_redact.ts', 'export const token = 1\n')
    expect(JSON.stringify(await freshHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-noheading')))).toContain(POINTER_IN_JSON)
  })

  it('stays silent when the project has no CLAUDE.arch.md, because the doc is never read', async () => {
    fs.rmSync(path.join(root, ARCH_DOC))
    const file = put('src/secret_redact.ts', 'export const token = 1\n')
    expect(JSON.stringify(await preWriteRewriteHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-nodoc')))).not.toContain(POINTER_IN_JSON)
  })

  it('fails open for a Codex apply_patch, whose patch text carries no file_path', async () => {
    // HAND-DERIVED: a hand-written apply_patch envelope; the Codex wire shape was not read this run.
    const patch = '*** Begin Patch\n*** Update File: src/session.ts\n@@\n-old\n+new\n*** End Patch'
    const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { command: patch }, raw: { cwd: root }, sessionId: 'arch-owner-codex' })
    expect(JSON.stringify(await preWriteRewriteHandler(event))).not.toContain(POINTER_IN_JSON)
  })
})
