/** A .tsbuildinfo cache is refused to a plain whole Read, but a Grep, an unseen explicit slice and a read after a change pass, as they do for a lock file. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { relayInProcess } from '../src/relay.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// HAND-DERIVED: a small JSON text under the .tsbuildinfo name; its lines are the input under test, not tsc output.
const TEXT = Array.from({ length: 40 }, (_, i) => `  "file-${i}.ts": "v${i}",`).join('\n')

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function makeFile(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-tsbuildinfo-')))
  dirs.push(root)
  const file = path.join(root, 'app.tsbuildinfo')
  fs.writeFileSync(file, TEXT)
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(file, past, past)
  return file
}

function newSession(): string {
  return `s-tsbuildinfo-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

// HAND-DERIVED: Claude Code's Read, Grep and post-Read payloads as the host sends them (tool_name and tool_input).
function readEvent(sid: string, filePath: string, offset?: number, limit?: number): HookEvent {
  const toolInput = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

function readSuccess(sid: string, filePath: string, text: string, offset?: number, limit?: number): HookEvent {
  const toolInput = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, tool_response: { type: 'text', file: { content: text } } }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

function grepEvent(sid: string, filePath: string, pattern: string): HookEvent {
  const toolInput = { pattern, path: filePath }
  return { eventName: 'pre_tool_use', toolName: 'Grep', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Grep', tool_input: toolInput } }
}

// HAND-DERIVED: a Copilot CLI view reaches the hooks remapped to Read with file_path (copilot_cli.ts remapToolInput, TOOL_TO_TG.view).
function viewEvent(sid: string, filePath: string): HookEvent {
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { path: filePath, file_path: filePath }, sessionId: sid, agentId: undefined, raw: { sessionId: sid, toolName: 'view', toolArgs: { path: filePath } } }
}

async function copilotHook(event: 'preToolUse' | 'postToolUse', payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
  try {
    const result = await runAdapter('copilot_cli', { event, input: JSON.stringify(payload) }, { early: () => 0, relay: (name, body, wait) => relayInProcess(name, body, wait) })
    return result.stdout.trim() === '' ? {} : (JSON.parse(result.stdout) as Record<string, unknown>)
  } finally {
    if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
  }
}

describe('a .tsbuildinfo file, Claude Code payloads', () => {
  it('control: a plain whole Read is still refused', async () => {
    const file = makeFile()
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(out.hookType).toBe('deny')
  })

  it('a Grep of it is not refused', async () => {
    const file = makeFile()
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(grepEvent(sid, file, 'file-7')))
    expect(out.hookType).not.toBe('deny')
  })

  it('a bounded window is not refused, and an unseen one after it is not refused either', async () => {
    const file = makeFile()
    const sid = newSession()
    const first = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 5)))
    expect(first.hookType).not.toBe('deny')
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, TEXT.split('\n').slice(0, 5).join('\n'), 1, 5)))
    const next = await asHook(sid, () => preReadHandler(readEvent(sid, file, 6, 5)))
    expect(next.hookType).not.toBe('deny')
  })

  it('control: a repeat of a delivered window is still refused', async () => {
    const file = makeFile()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 5)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, TEXT.split('\n').slice(0, 5).join('\n'), 1, 5)))
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 5)))
    expect(again.hookType).toBe('deny')
  })

  it('a whole Read after the file changed since a delivered read is not refused', async () => {
    const file = makeFile()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 5)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, TEXT)))
    fs.writeFileSync(file, `${TEXT}\n  "late.ts": "v",`)
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).not.toBe('deny')
  })
})

describe('a .tsbuildinfo file, Copilot CLI payloads', () => {
  it('control: a plain whole view is still refused', async () => {
    const file = makeFile()
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    expect(out.hookType).toBe('deny')
  })

  it('a grep of it is not refused, through the Copilot CLI hook', async () => {
    const file = makeFile()
    const out = await copilotHook('preToolUse', { sessionId: newSession(), workingDirectory: path.dirname(file), toolName: 'grep', toolArgs: { pattern: 'file-7', path: file } })
    expect(out['permissionDecision']).not.toBe('deny')
  })

  it('a view_range window is not refused, and an unseen one after it is not refused either', async () => {
    const file = makeFile()
    const sid = newSession()
    const base = { sessionId: sid, workingDirectory: path.dirname(file), toolName: 'view' }
    const first = await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    expect(first['permissionDecision']).not.toBe('deny')
    await copilotHook('postToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] }, toolResult: { resultType: 'success', textResultForLlm: TEXT.split('\n').slice(0, 5).join('\n') } })
    const next = await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [6, 10] } })
    expect(next['permissionDecision']).not.toBe('deny')
  })

  it('control: a repeat view_range window is still refused, through the Copilot CLI hook', async () => {
    const file = makeFile()
    const sid = newSession()
    const base = { sessionId: sid, workingDirectory: path.dirname(file), toolName: 'view' }
    await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    await copilotHook('postToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] }, toolResult: { resultType: 'success', textResultForLlm: TEXT.split('\n').slice(0, 5).join('\n') } })
    const again = await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    expect(again['permissionDecision']).toBe('deny')
  })
})
