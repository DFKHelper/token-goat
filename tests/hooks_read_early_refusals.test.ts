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

const LOCK = Array.from({ length: 400 }, (_, i) => `    "pkg-${i}": { "version": "1.0.${i}", "resolved": "https://registry.example/pkg-${i}.tgz" }`).join(',\n')
const LOCK_TEXT = `{\n  "lockfileVersion": 3,\n  "packages": {\n${LOCK}\n  }\n}\n`
const ENV_TEXT = 'API_HOST=example.test\nAPI_PORT=8080\n'
const CONTENT_TEXT = Array.from({ length: 120 }, (_, i) => `entry ${i}: value ${i}`).join('\n')

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A fresh file under the gitignored .scratch folder of the checkout, so the file is not treated as a temp path. */
function makeFile(name: string, text: string): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-early-refusal-')))
  dirs.push(root)
  const file = path.join(root, name)
  fs.writeFileSync(file, text)
  // Backdate so a read right after the write is not inside the mtime tick that rereadIdentity treats as changed.
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(file, past, past)
  return file
}

function newSession(): string {
  return `s-early-refusal-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

// HAND-DERIVED: Claude Code's Read, Grep and post-Read payloads as the host sends them (tool_name and tool_input, Grep carrying path).
function readInput(filePath: string, offset?: number, limit?: number): Record<string, unknown> {
  return offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
}

function readEvent(sid: string, filePath: string, offset?: number, limit?: number): HookEvent {
  const toolInput = readInput(filePath, offset, limit)
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

function readSuccess(sid: string, filePath: string, text: string, offset?: number, limit?: number): HookEvent {
  const toolInput = readInput(filePath, offset, limit)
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

// The Copilot CLI hook as the hook server runs it: the raw payload goes through the adapter, so its tool-name mapping is exercised too.
async function copilotHook(event: 'preToolUse' | 'postToolUse' | 'postToolUseFailure', payload: Record<string, unknown>): Promise<Record<string, unknown>> {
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

function viewDelivered(sid: string, filePath: string, text: string): HookEvent {
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput: { path: filePath, file_path: filePath }, sessionId: sid, agentId: undefined, raw: { sessionId: sid, toolName: 'view', toolArgs: { path: filePath }, toolResult: { textResultForLlm: text } } }
}

describe('a lock file, Claude Code payloads', () => {
  it('control: a first whole Read of a lock file is still refused', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(out.hookType).toBe('deny')
  })

  it('a Grep of a lock file is not refused', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(grepEvent(sid, file, 'pkg-7')))
    expect(out.hookType).not.toBe('deny')
  })

  it('an unseen explicit slice of a lock file is not refused', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 5)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, '{\n  "lockfileVersion": 3,', 1, 5)))
    const next = await asHook(sid, () => preReadHandler(readEvent(sid, file, 6, 5)))
    expect(next.hookType).not.toBe('deny')
  })
})

describe('a .env file, Claude Code payloads', () => {
  it('control: a whole re-read of an unchanged .env file is still refused', async () => {
    const file = makeFile('.env', ENV_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, ENV_TEXT)))
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).toBe('deny')
  })

  it('a .env file changed since the last read is not refused', async () => {
    const file = makeFile('.env', ENV_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, ENV_TEXT)))
    fs.writeFileSync(file, `${ENV_TEXT}API_TIMEOUT=30000\n`)
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).not.toBe('deny')
  })

  it('a Grep of a .env file already read is not refused', async () => {
    const file = makeFile('.env', ENV_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, ENV_TEXT)))
    const out = await asHook(sid, () => preReadHandler(grepEvent(sid, file, 'API_PORT')))
    expect(out.hookType).not.toBe('deny')
  })
})

describe('a content.json file, Claude Code payloads', () => {
  it('control: a whole re-read of a delivered content.json file is still refused', async () => {
    const file = makeFile('content.json', CONTENT_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CONTENT_TEXT)))
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).toBe('deny')
  })

  it('an unseen slice after a delivered slice is not refused', async () => {
    const file = makeFile('content.json', CONTENT_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CONTENT_TEXT, 1, 50)))
    const next = await asHook(sid, () => preReadHandler(readEvent(sid, file, 51, 50)))
    expect(next.hookType).not.toBe('deny')
  })
})

describe('a .env file, Copilot CLI payloads', () => {
  it('a .env file changed since a delivered view is not refused on a repeat view', async () => {
    const file = makeFile('.env', ENV_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    await asHook(sid, () => postReadHandler(viewDelivered(sid, file, ENV_TEXT)))
    fs.writeFileSync(file, `${ENV_TEXT}API_TIMEOUT=30000\n`)
    const again = await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    expect(again.hookType).not.toBe('deny')
  })

  it('control: a repeat view of an unchanged delivered .env file is still refused', async () => {
    const file = makeFile('.env', ENV_TEXT)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    await asHook(sid, () => postReadHandler(viewDelivered(sid, file, ENV_TEXT)))
    const again = await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    expect(again.hookType).toBe('deny')
  })
})

describe('a lock file, Copilot CLI payloads', () => {
  it('control: a first whole view of a lock file is still refused', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    const out = await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    expect(out.hookType).toBe('deny')
  })

  it('a Grep of a lock file is not refused, through the Copilot CLI hook', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const out = await copilotHook('preToolUse', { sessionId: newSession(), workingDirectory: path.dirname(file), toolName: 'grep', toolArgs: { pattern: 'pkg-7', path: file } })
    expect(out['permissionDecision']).not.toBe('deny')
  })

  it('an unseen view_range slice of a lock file is not refused, through the Copilot CLI hook', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    const base = { sessionId: sid, workingDirectory: path.dirname(file), toolName: 'view' }
    await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    await copilotHook('postToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] }, toolResult: { resultType: 'success', textResultForLlm: '{\n  "lockfileVersion": 3,' } })
    const next = await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [6, 10] } })
    expect(next['permissionDecision']).not.toBe('deny')
  })

  it('control: a repeat view_range slice of a lock file is still refused, through the Copilot CLI hook', async () => {
    const file = makeFile('package-lock.json', LOCK_TEXT)
    const sid = newSession()
    const base = { sessionId: sid, workingDirectory: path.dirname(file), toolName: 'view' }
    await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    await copilotHook('postToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] }, toolResult: { resultType: 'success', textResultForLlm: '{\n  "lockfileVersion": 3,' } })
    const again = await copilotHook('preToolUse', { ...base, toolArgs: { path: file, view_range: [1, 5] } })
    expect(again['permissionDecision']).toBe('deny')
  })
})
