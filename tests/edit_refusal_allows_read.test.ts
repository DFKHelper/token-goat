// A refused Edit names a Read, and that Read must not be refused in turn. Claude Code counts only its own Read tool, so lines a token-goat command, `cat` or `sed` showed do not satisfy its read-before-edit rule, while token-goat booked them and refused the Read as already served. On the `file_not_read_yet` failure the file's booked ranges, range lock and command-made read counts are forgotten, so the advised Read passes once; a repeat of it is refused as before. Provenance: the Claude Code error wording is FORMAT-DERIVED from tests/tool_error_class.test.ts (File has not been read yet. Read it first before writing to it.) and the payload keys from tests/edit_failure_fenced_context.test.ts. Copilot CLI's edit tool has no read-first rule, so its failure wordings (No match found for old_str) are HAND-DERIVED; no never-read failure exists there.

import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { loadNearMiss, postToolUseFailureWithExtras } from '../src/hooks_tool_failure.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

const NEVER_READ = 'File has not been read yet. Read it first before writing to it.'
const NO_MATCH = 'No match found for old_str'
const MD = Array.from({ length: 1600 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make the document a realistic size.\n`).join('\n')
const JSON_BODY = JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ id: i, name: `entry-${i}`, note: 'filler text for the row' })), null, 2)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout, so the files are not treated as temp paths. */
function makeRoot(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-refused-edit-')))
  dirs.push(root)
  return root
}

function newSession(): string {
  return `s-refused-edit-${process.pid}-${Math.random().toString(36).slice(2)}`
}

/** One load, handle and save per hook call, as relay.ts runs it. */
async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

let toolSeq = 0
function bashEvent(sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use', stdout = ''): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command }, tool_use_id: `toolu_${++toolSeq}` }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, exit_code: 0 }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

async function runBash(sid: string, cwd: string, command: string, stdout: string): Promise<void> {
  await asHook(sid, () => preBashHandler(bashEvent(sid, cwd, command, 'pre_tool_use')))
  await asHook(sid, () => postBashHandler(bashEvent(sid, cwd, command, 'post_tool_use', stdout)))
}

const claudeRead = (sid: string, file: string, window?: [number, number]): HookEvent => {
  const toolInput: Record<string, unknown> = window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

const claudeReadDone = (sid: string, file: string, text: string, window?: [number, number]): HookEvent => {
  const toolInput: Record<string, unknown> = window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput, tool_response: { type: 'text', file: { filePath: file, content: text, numLines: text.split('\n').length, startLine: window?.[0] ?? 1, totalLines: 2002 } } } }
}

const claudeEditFailure = (sid: string, file: string, error: string): HookEvent => {
  const toolInput: Record<string, unknown> = { file_path: file, old_string: 'Paragraph 3 ', new_string: 'x' }
  return { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Edit', tool_input: toolInput, error } }
}

// Copilot CLI's view and edit tools reach the handlers as Read and Edit with path, view_range and old_str renamed by the adapter's input map; the raw block keeps its own keys.
const copilotView = (sid: string, file: string, range: [number, number]): HookEvent => {
  const toolInput: Record<string, unknown> = { file_path: file, offset: range[0], limit: range[1] - range[0] + 1 }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { toolName: 'view', toolArgs: { path: file, view_range: range } } }
}

const copilotEditFailure = (sid: string, file: string, error: string): HookEvent => {
  const toolInput: Record<string, unknown> = { file_path: file, old_string: 'Paragraph 3 ', new_string: 'x' }
  return { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: sid, agentId: undefined, raw: { toolName: 'edit', toolArgs: { path: file, old_str: 'Paragraph 3 ', new_str: 'x' }, error } }
}

/** A project whose file was shown to the model only by commands: sed lines 1-40, then a cat, and five other files after it so the file is outside the recent-read protection window. */
async function bookedByCommands(file: string, root: string, body: string, sid: string, withRange: boolean): Promise<void> {
  // Compression is off so the cat arrives whole: a large Markdown cat is otherwise folded to its heading tree and no longer books the file as read (c2a84ecac), which is a different case from the one pinned here.
  if (!file.endsWith('.md')) return bookCommands(file, root, body, sid, withRange)
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
  try {
    await bookCommands(file, root, body, sid, withRange)
  } finally {
    vi.unstubAllEnvs()
    invalidateConfigCache()
  }
}

async function bookCommands(file: string, root: string, body: string, sid: string, withRange: boolean): Promise<void> {
  if (withRange) await runBash(sid, root, `sed -n '1,40p' ${file}`, body.split('\n').slice(0, 40).join('\n'))
  else await runBash(sid, root, `cat ${file}`, body)
  for (let i = 0; i < 5; i++) {
    const other = path.join(root, `other${i}.txt`)
    fs.writeFileSync(other, `other ${i}\n`)
    await runBash(sid, root, `cat ${other}`, `other ${i}\n`)
  }
}

describe.each([
  { kind: 'a ranged Read of a Markdown file', name: 'GUIDE.md', body: MD, window: [1, 40] as [number, number] },
  { kind: 'a whole-file Read of a Markdown file', name: 'GUIDE.md', body: MD, window: undefined },
  { kind: 'a ranged Read of a JSON file', name: 'data.json', body: JSON_BODY, window: [1, 40] as [number, number] },
])('Claude Code: $kind after commands showed the file and an Edit was refused', ({ name, body, window }) => {
  /** The same Read, delivered, then repeated in a session no command ever touched: what a forgotten file must answer like. */
  async function untouchedRepeat(): Promise<string> {
    const root = makeRoot()
    const file = path.join(root, name)
    fs.writeFileSync(file, body)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(claudeRead(sid, file, window)))
    await asHook(sid, () => postReadHandler(claudeReadDone(sid, file, window === undefined ? body : body.split('\n').slice(window[0] - 1, window[1]).join('\n'), window)))
    return (await asHook(sid, () => preReadHandler(claudeRead(sid, file, window)))).hookType
  }

  async function scenario(withEdit: boolean, refusedFirst = false): Promise<{ before: string; after: string; repeat: string }> {
    const root = makeRoot()
    const file = path.join(root, name)
    fs.writeFileSync(file, body)
    const sid = newSession()
    await loadNearMiss()
    await bookedByCommands(file, root, body, sid, false)
    const before = withEdit && !refusedFirst ? 'not asked' : (await asHook(sid, () => preReadHandler(claudeRead(sid, file, window)))).hookType
    if (withEdit) await asHook(sid, () => postToolUseFailureWithExtras(claudeEditFailure(sid, file, NEVER_READ)))
    const after = (await asHook(sid, () => preReadHandler(claudeRead(sid, file, window)))).hookType
    await asHook(sid, () => postReadHandler(claudeReadDone(sid, file, window === undefined ? body : body.split('\n').slice(window[0] - 1, window[1]).join('\n'), window)))
    const repeat = (await asHook(sid, () => preReadHandler(claudeRead(sid, file, window)))).hookType
    return { before, after, repeat }
  }

  it('is refused today without a refused Edit, and stays refused', async () => {
    const run = await scenario(false)
    expect(run.before).toBe('deny')
  })

  it('is allowed once after the refused Edit, and its identical repeat is refused again', async () => {
    const run = await scenario(true)
    expect(run.after).not.toBe('deny')
    expect(run.repeat).toBe(await untouchedRepeat())
    expect(run.repeat).not.toBe('pass')
  })

  it('is allowed once after the refused Edit even when an earlier refusal of the same Read locked its range', async () => {
    const run = await scenario(true, true)
    expect(run.before).toBe('deny')
    expect(run.after).not.toBe('deny')
    expect(run.repeat).toBe(await untouchedRepeat())
    expect(run.repeat).not.toBe('pass')
  })
})

describe('Claude Code: what a refused Edit does not forget', () => {
  it('a failure other than file_not_read_yet leaves the booked ranges and the refusal alone', async () => {
    const root = makeRoot()
    const file = path.join(root, 'GUIDE.md')
    fs.writeFileSync(file, MD)
    const sid = newSession()
    await bookedByCommands(file, root, MD, sid, false)
    await asHook(sid, () => postToolUseFailureWithExtras(claudeEditFailure(sid, file, 'String to replace not found in file.')))
    expect((await asHook(sid, () => preReadHandler(claudeRead(sid, file, [1, 40])))).hookType).toBe('deny')
  })

  it('the refused Edit of one file leaves another file refused', async () => {
    const root = makeRoot()
    const first = path.join(root, 'GUIDE.md')
    const second = path.join(root, 'OTHER.md')
    fs.writeFileSync(first, MD)
    fs.writeFileSync(second, MD)
    const sid = newSession()
    await bookedByCommands(first, root, MD, sid, false)
    vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
    invalidateConfigCache()
    try {
      await runBash(sid, root, `cat ${second}`, MD)
    } finally {
      vi.unstubAllEnvs()
      invalidateConfigCache()
    }
    await asHook(sid, () => postToolUseFailureWithExtras(claudeEditFailure(sid, first, NEVER_READ)))
    expect((await asHook(sid, () => preReadHandler(claudeRead(sid, second, [1, 40])))).hookType).toBe('deny')
  })
})

describe('Copilot CLI: its edit tool has no read-first rule, so nothing changes', () => {
  it('a failed edit leaves the booked lines refused for a view of them', async () => {
    const root = makeRoot()
    const file = path.join(root, 'GUIDE.md')
    fs.writeFileSync(file, MD)
    const sid = newSession()
    await bookedByCommands(file, root, MD, sid, false)
    const before = (await asHook(sid, () => preReadHandler(copilotView(sid, file, [1, 40])))).hookType
    await asHook(sid, () => postToolUseFailureWithExtras(copilotEditFailure(sid, file, NO_MATCH)))
    const after = (await asHook(sid, () => preReadHandler(copilotView(sid, file, [1, 40])))).hookType
    expect(before).toBe('deny')
    expect(after).toBe('deny')
  })
})
