import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { postToolUseFailureWithExtras } from '../src/hooks_tool_failure.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// HAND-DERIVED: a markdown file of about 100 KB with a heading per section, the size and shape of the large .md read the host refused in the bug report. The failure text follows the host wording the reached-model test cites ('exceeds maximum allowed tokens ... use offset and limit').
const LINES = Array.from({ length: 1600 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make the document a realistic size.\n`)
const DOC = LINES.join('\n')
const TOO_LARGE_TEXT = 'File content (30000 tokens) exceeds maximum allowed tokens (25000). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout, so the file is not treated as a temp path. */
function makeDoc(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-failed-read-')))
  dirs.push(root)
  const file = path.join(root, 'GUIDE.md')
  fs.writeFileSync(file, DOC)
  return file
}

function newSession(): string {
  return `s-failed-read-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function readEvent(sid: string, filePath: string, offset?: number, limit?: number): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

function readSuccess(sid: string, filePath: string, text: string): HookEvent {
  const toolInput: Record<string, unknown> = { file_path: filePath }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, tool_response: { type: 'text', file: { content: text } } }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

function readFailure(sid: string, filePath: string, error: string, offset?: number, limit?: number): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, error }
  return { eventName: 'post_tool_use_failure', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

describe('a Read the host failed was never delivered (Claude Code payloads)', () => {
  it('a failed whole Read then a ranged Read is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    expect(retry.hookType).not.toBe('deny')
  })

  it('a delivered Read, then a failed Read, then the same Read again behaves as after the delivered Read alone', async () => {
    const control = makeDoc()
    const controlSid = newSession()
    await asHook(controlSid, () => preReadHandler(readEvent(controlSid, control)))
    await asHook(controlSid, () => postReadHandler(readSuccess(controlSid, control, DOC)))
    const expected = await asHook(controlSid, () => preReadHandler(readEvent(controlSid, control)))

    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    // The retry is a ranged read the pre-hook allows; the host fails it, so its booking is taken back.
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT, 1, 50)))
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).toBe(expected.hookType)
  })

  it('a later delivered Read clears the failed one, so a repeat is refused again', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(retry.hookType).not.toBe('deny')
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })
})
