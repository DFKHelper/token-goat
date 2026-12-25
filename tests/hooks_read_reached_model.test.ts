import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// HAND-DERIVED: a markdown file over the large-file threshold with many headings, so the heading-tree branch in preReadHandler applies. Layout and tool spellings follow coreutils `tail -n` and the host's own 'exceeds maximum allowed tokens' failure text.
const SECTIONS = Array.from({ length: 60 }, (_, i) => `## Section ${i}\n\n${`Prose line for section ${i}. `.repeat(30)}\n`)
const DOC = SECTIONS.join('\n')
const LINES = DOC.split('\n')

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout: a temp-directory path is excluded from tail recording on purpose (isTempPath). */
function makeDoc(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-reached-')))
  dirs.push(root)
  const file = path.join(root, 'CHANGELOG.md')
  fs.writeFileSync(file, DOC)
  return file
}

function newSession(): string {
  return `s-reached-${process.pid}-${Math.random().toString(36).slice(2)}`
}

/** One load and save per hook call, as relay.ts runs it, so what a hook records has to survive the store's merge. */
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
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: {} }
}

function bashEvent(sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use', stdout = ''): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

describe('a read that never reached the model is not "already read" (Claude Code payloads)', () => {
  it('tail -20 then a full Read is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    const cwd = path.dirname(file)
    // tail -N with N <= 10 is never recorded (extractTailFile: "already surgical"), so the row uses the N that is recorded.
    const tailOut = LINES.slice(-20).join('\n')
    await asHook(sid, () => preBashHandler(bashEvent(sid, cwd, `tail -20 ${file}`, 'pre_tool_use')))
    await asHook(sid, () => postBashHandler(bashEvent(sid, cwd, `tail -20 ${file}`, 'post_tool_use', tailOut)))
    const result = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(result.hookType).not.toBe('deny')
  })

})
