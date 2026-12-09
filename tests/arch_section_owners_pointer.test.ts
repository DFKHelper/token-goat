/** Pre-edit pointer at the owning CLAUDE.arch.md heading, through the real handler and the Copilot adapter. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookAdapters from '../src/hook_adapters.js'
import type * as HooksWrite from '../src/hooks_write.js'
import type * as Relay from '../src/relay.js'

const { makeHookEvent } = await import('./helpers/hook-event.js')

// Loaded afresh in beforeEach: clearModuleCaches() would drop every hook handler of a graph imported once (hook_registry.ts::clearHooks), and the handlers register only when relay.ts is first imported, so the Copilot row's relay would dispatch to nothing and answer `{}`. A fresh graph per row registers them again, as a spawned hook does, and starts with empty shown-hint state.
let preWriteRewriteHandler: typeof HooksWrite.preWriteRewriteHandler
let runAdapter: typeof HookAdapters.runAdapter
let relayInProcess: typeof Relay.relayInProcess

const POINTER = 'Before changing this file read: token-goat section "CLAUDE.arch.md::Security Boundaries"'
// The same text inside a JSON-encoded hook output, where each quote is escaped.
const POINTER_IN_JSON = JSON.stringify(POINTER).slice(1, -1)
const ARCH_DOC = 'CLAUDE.arch.md'
const WITH_HEADING = '# Architecture\n\n## Security Boundaries\n\nRedaction runs before any write.\n'

let root = ''

beforeEach(async () => {
  vi.resetModules()
  ;({ preWriteRewriteHandler } = await import('../src/hooks_write.js'))
  ;({ runAdapter } = await import('../src/hook_adapters.js'))
  ;({ relayInProcess } = await import('../src/relay.js'))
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

// FORMAT-DERIVED: src/hook_adapters.ts:432 reads cwd or workingDirectory; args per src/hooks_cli.ts.
async function copilotEdit(file: string, oldStr: string, newStr: string): Promise<string> {
  const toolArgs = { path: file, old_str: oldStr, new_str: newStr }
  const input = JSON.stringify({ sessionId: 'arch-owner-copilot', cwd: root, toolName: 'edit', toolArgs })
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
    fs.writeFileSync(path.join(root, ARCH_DOC), '# Architecture\n\n## Other Section\n\nText.\n')
    const file = put('src/secret_redact.ts', 'export const token = 1\n')
    expect(JSON.stringify(await preWriteRewriteHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-noheading')))).toContain(POINTER_IN_JSON)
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

  it('names the owning heading for an Edit with file_path, so the apply_patch silence above is not vacuous', async () => {
    // HAND-DERIVED: the same Codex-style event as the apply_patch row above, with a file_path input key.
    const file = put('src/session.ts', 'export const session = 1\n')
    const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { file_path: file, old_string: 'session = 1', new_string: 'session = 2' }, raw: { cwd: root }, sessionId: 'arch-owner-codex-control' })
    expect(JSON.stringify(await preWriteRewriteHandler(event))).toContain(POINTER_IN_JSON)
  })

  it('names the owner of the second file of a multi-file Codex apply_patch', async () => {
    // FORMAT-DERIVED: src/hooks_cli.ts derivedPaths sends a multi-file patch as file_paths, no file_path.
    const plain = put('src/plain_module.ts', 'export const plain = 1\n')
    const owned = put('src/session.ts', 'export const session = 1\n')
    const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { file_paths: [plain, owned], old_string: 'session = 1', new_string: 'session = 2' }, raw: { cwd: root }, sessionId: 'arch-owner-codex-multi' })
    expect(JSON.stringify(await preWriteRewriteHandler(event))).toContain(POINTER_IN_JSON)
  })

  it('stays silent for a multi-file Codex apply_patch when no file has an owner', async () => {
    // FORMAT-DERIVED: the derivedPaths shape of the row above, with no owned file in the patch.
    const first = put('src/plain_one.ts', 'export const one = 1\n')
    const second = put('src/plain_two.ts', 'export const two = 2\n')
    const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Edit', toolInput: { file_paths: [first, second], old_string: 'one = 1', new_string: 'one = 2' }, raw: { cwd: root }, sessionId: 'arch-owner-codex-multi-silent' })
    expect(JSON.stringify(await preWriteRewriteHandler(event))).not.toContain(POINTER_IN_JSON)
  })

  it('stays silent for a nested package whose only doc is the root CLAUDE.arch.md', async () => {
    const file = put('packages/web/src/secret_redact.ts', 'export const token = 1\n')
    expect(JSON.stringify(await preWriteRewriteHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-nested-silent')))).not.toContain(POINTER_IN_JSON)
  })

  it('names the owning heading for a nested package once its own CLAUDE.arch.md exists', async () => {
    put('packages/web/CLAUDE.arch.md', WITH_HEADING)
    const file = put('packages/web/src/secret_redact.ts', 'export const token = 1\n')
    expect(JSON.stringify(await preWriteRewriteHandler(edit(file, 'token = 1', 'token = 2', 'arch-owner-nested-doc')))).toContain(POINTER_IN_JSON)
  })
})
