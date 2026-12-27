/** A patch edit names its files only inside the patch text, so the post-edit hook queued nothing for it on Copilot CLI (its apply_patch tool was unmapped and the shim dropped a non-JSON toolArgs) and on Hermes (patch with mode "patch" carries no `path`). Each row sends the host's payload through `normalizePayload` and `postEditHandler` and reads the dirty queue. PROVENANCE: the V4A patch text is FORMAT-DERIVED from the headers `patchFilePaths` documents (VS Code 1.137.0 extension.js apply_patch parser). Copilot CLI: no real capture of an apply_patch payload exists; `{toolName, toolArgs}` is the shape of the CAPTURE tests/fixtures/copilot_cli_1_0_88 payloads and the raw-string toolArgs is HAND-DERIVED from github/copilot-cli#3349 (toolArgs may arrive as a string). Hermes: `{mode: "patch", patch: <V4A text>}` is FORMAT-DERIVED from Hermes's patch tool schema as the 399-N15 report read it (not captured; the replace-mode `path` shape is the CAPTURE tests/fixtures/hermes/pre_tool_call-3.json). */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-patchq-'))
const TEST_CONFIG_PATH = path.join(DATA_DIR, 'config.toml')

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => TEST_CONFIG_PATH }
})

const { postEditHandler } = await import('../src/hooks_edit.js')
const { getDirtyPaths, clearDirtyQueue } = await import('../src/hooks_index.js')
const { normalizePayload } = await import('../src/hooks_cli.js')
const { normalizePath } = await import('../src/paths.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { invalidateConfigCache } = await import('../src/config.js')
const { COPILOT_CLI_HOOK_SCRIPT } = await import('../src/bridges/copilot_cli.js')
const { writeInProcessFake } = await import('./helpers/copilot_inprocess_fake.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')

const CWD = path.resolve('/tg_patchq_proj')
const PATCH = ['*** Begin Patch', '*** Add File: added.ts', '+export const a = 1', '*** Update File: old/name.ts', '*** Move to: new/name.ts', '@@', '-x', '+y', '*** Delete File: gone.ts', '*** End Patch'].join('\n')
const EXPECTED = ['added.ts', 'old/name.ts', 'new/name.ts', 'gone.ts'].map((p) => normalizePath(path.join(CWD, p))).sort()

const tempDirs: string[] = []

function queuedAfter(normalized: Record<string, unknown>): string[] {
  const event: HookEvent = makeHookEvent({
    eventName: 'post_tool_use',
    toolName: normalized['tool_name'] as string,
    toolInput: (normalized['tool_input'] ?? {}) as Record<string, unknown>,
    sessionId: 'patchq',
    raw: { cwd: CWD },
  })
  postEditHandler(event)
  return getDirtyPaths().sort()
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  invalidateConfigCache()
})

afterEach(() => {
  clearDirtyQueue()
  invalidateConfigCache()
})

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
})

/** Run the Copilot CLI shim once on `payload` and return the canonical payload it forwarded to token-goat. */
function shimForwarded(payload: Record<string, unknown>): Record<string, unknown> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-patchq-shim-'))
  tempDirs.push(cwd)
  const scriptPath = path.join(cwd, 'shim.js')
  fs.writeFileSync(scriptPath, COPILOT_CLI_HOOK_SCRIPT, 'utf8')
  const capturePath = path.join(cwd, 'captured-stdin.json')
  const entryPath = writeInProcessFake(cwd, { capturePath })
  spawnSync(process.execPath, [scriptPath, 'postToolUse', entryPath], { cwd, input: JSON.stringify(payload), encoding: 'utf8', timeout: 60000, env: process.env })
  expect(fs.existsSync(capturePath), 'the shim forwarded nothing').toBe(true)
  return JSON.parse(fs.readFileSync(capturePath, 'utf8')) as Record<string, unknown>
}

describe('Copilot CLI apply_patch', () => {
  it('queues every added, updated, moved and deleted file, through the shim and the relay', () => {
    const forwarded = shimForwarded({ sessionId: 'patchq-copilot', cwd: CWD, toolName: 'apply_patch', toolArgs: PATCH, toolResult: { resultType: 'success', textResultForLlm: 'ok' } })
    const normalized = normalizePayload({ ...forwarded, cwd: CWD }, 'copilot_cli')
    expect(normalized['tool_name']).toBe('Edit')
    expect(queuedAfter(normalized)).toEqual(EXPECTED)
  })

  it('also reads a toolArgs object that carries the patch under input', () => {
    const forwarded = shimForwarded({ sessionId: 'patchq-copilot', cwd: CWD, toolName: 'apply_patch', toolArgs: { input: PATCH }, toolResult: { resultType: 'success', textResultForLlm: 'ok' } })
    expect(queuedAfter(normalizePayload({ ...forwarded, cwd: CWD }, 'copilot_cli'))).toEqual(EXPECTED)
  })

  it('fails open on a malformed patch and on a toolArgs that is no patch at all', () => {
    expect(queuedAfter(normalizePayload({ tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File:   \nnot a patch' } }, 'copilot_cli'))).toEqual([])
    expect(queuedAfter(normalizePayload({ tool_name: 'apply_patch', tool_input: { input: 42 } }, 'copilot_cli'))).toEqual([])
    expect(queuedAfter(normalizePayload({ tool_name: 'apply_patch', tool_input: {} }, 'copilot_cli'))).toEqual([])
  })
})

describe('Hermes patch with mode "patch"', () => {
  it('queues every added, updated, moved and deleted file', () => {
    const normalized = normalizePayload({ hook_event_name: 'post_tool_call', tool_name: 'patch', tool_input: { mode: 'patch', patch: PATCH }, session_id: 'patchq-hermes', cwd: CWD, extra: { result: '{"success": true}' } }, 'hermes')
    expect(normalized['tool_name']).toBe('Edit')
    expect(queuedAfter(normalized)).toEqual(EXPECTED)
  })

  it('keeps the replace-mode path as the one queued file and fails open on a malformed patch', () => {
    const replace = normalizePayload({ hook_event_name: 'post_tool_call', tool_name: 'patch', tool_input: { path: 'r.ts', old_string: 'a', new_string: 'b' }, cwd: CWD }, 'hermes')
    expect(queuedAfter(replace)).toEqual([normalizePath(path.join(CWD, 'r.ts'))])
    clearDirtyQueue()
    expect(queuedAfter(normalizePayload({ tool_name: 'patch', tool_input: { mode: 'patch', patch: 'not a patch' }, cwd: CWD }, 'hermes'))).toEqual([])
    expect(queuedAfter(normalizePayload({ tool_name: 'patch', tool_input: { mode: 'patch', patch: 7 }, cwd: CWD }, 'hermes'))).toEqual([])
  })
})
