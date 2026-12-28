import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { translateCopilotPayload } from '../src/bridges/copilot_cli.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'

// HAND-DERIVED: a markdown file of about 1600 headed sections, large enough that the truncated-read redirect applies.
const SECTIONS = Array.from({ length: 1600 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make the document a realistic size.\n`)
const DOC = SECTIONS.join('\n')
// HAND-DERIVED: the first part of DOC a host delivers when it cuts a whole Read short.
const CUT_TEXT = DOC.slice(0, 20000)

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout, so the file is not treated as a temp path. */
function makeDoc(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-cut-slice-')))
  dirs.push(root)
  const file = path.join(root, 'GUIDE.md')
  fs.writeFileSync(file, DOC)
  return file
}

function newSession(): string {
  return `s-cut-slice-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

/** The text the model is shown when the hook refuses or hints at a read; empty when it hands the read over. */
function shownText(out: HookOutput): string {
  if (out.hookType === 'deny') return out.message
  return out.hookType === 'context' ? out.context : ''
}

/** A read the hook hands over: not denied, and no refusal, unchanged or already-read wording in what the model sees. */
function expectServed(out: HookOutput): void {
  expect(out.hookType).not.toBe('deny')
  expect(shownText(out)).not.toMatch(/Refused|already read|unchanged|truncated on last read/)
}

/** A read of a file changed outside: served, or denied only with a diff that shows the added line. */
function expectChangeServed(out: HookOutput): void {
  expect(shownText(out)).not.toMatch(/Refused|already read|unchanged/)
  if (out.hookType === 'deny') expect(out.message).toContain('A line added outside the session.')
}

function readEvent(sid: string, filePath: string, offset?: number, limit?: number): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

/** A Claude Code Read the host delivered; `cut` marks a whole Read it cut short at its token cap. */
function readSuccess(sid: string, filePath: string, text: string, offset?: number, limit?: number, cut = false): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  // FORMAT-DERIVED: truncatedByTokenCap is the flag isTruncatedReadDelivery reads from tool_response.file (src/hooks_read_slice.ts).
  const file: Record<string, unknown> = cut ? { content: text, truncatedByTokenCap: true } : { content: text }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, tool_response: { type: 'text', file } }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

/** The same Read as Copilot CLI sends it: a `view` call with `path` and, for a range, `view_range`, translated the way the bridge does. */
function copilotView(sid: string, filePath: string, viewRange?: [number, number]): HookEvent {
  const toolArgs: Record<string, unknown> = viewRange === undefined ? { path: filePath } : { path: filePath, view_range: viewRange }
  const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'view', tool_input: toolArgs })
  // The bridge's remapToolInput turns view_range into offset and limit (src/bridges/copilot_cli.ts:263-270).
  const input: Record<string, unknown> = { ...translated.tool_input }
  if (viewRange !== undefined) {
    input['offset'] = viewRange[0]
    input['limit'] = viewRange[1] - viewRange[0] + 1
  }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: input, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: input } }
}

describe('a Read the host cut short leaves the rest readable (Claude Code payloads)', () => {
  it('a cut-short whole Read, then a ranged Read of the rest, is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_TEXT, undefined, undefined, true)))
    const rest = await asHook(sid, () => preReadHandler(readEvent(sid, file, 801, 200)))
    expectServed(rest)
  })

  it('a cut-short whole Read, then a repeat whole Read, is still refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_TEXT, undefined, undefined, true)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })

  // HAND-DERIVED: 800 lines of DOC, each ending in a newline. The host's text after the last newline is not a line of the file (cat -n numbers 800 lines here), so line 801 was never delivered.
  const CUT_LINES_800 = DOC.split('\n').slice(0, 800).join('\n') + '\n'

  it('a cut-short whole Read ending in a newline leaves the next line readable', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_LINES_800, undefined, undefined, true)))
    const next = await asHook(sid, () => preReadHandler(readEvent(sid, file, 801, 1)))
    expectServed(next)
  })

  it('a cut-short whole Read ending in a newline, then a repeat whole Read, is still refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_LINES_800, undefined, undefined, true)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })

  it('a cut-short whole Read whose last delivered line is empty still books that empty line as seen', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_LINES_800 + '\n', undefined, undefined, true)))
    const emptyLine = await asHook(sid, () => preReadHandler(readEvent(sid, file, 801, 1)))
    expect(emptyLine.hookType).toBe('deny')
    const after = await asHook(sid, () => preReadHandler(readEvent(sid, file, 802, 1)))
    expectServed(after)
  })
})

describe('a file changed outside is served, not refused as unchanged (Claude Code payloads)', () => {
  it('a whole Read, a ranged Read after a change, then a whole Read is served', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    fs.writeFileSync(file, DOC + '\nA line added outside the session.\n')
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC.split('\n').slice(0, 50).join('\n'), 1, 50)))
    const whole = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expectChangeServed(whole)
  })

  it('a whole Read of a large .md changed outside is served, not refused with the heading tree', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    fs.writeFileSync(file, DOC + '\nA line added outside the session.\n')
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expectChangeServed(again)
  })
})

describe('the same rows as Copilot CLI view calls (translated payloads)', () => {
  it('a cut-short whole view, then a ranged view of the rest, is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, CUT_TEXT, undefined, undefined, true)))
    const rest = await asHook(sid, () => preReadHandler(copilotView(sid, file, [801, 1000])))
    expectServed(rest)
  })

  it('a whole view of a large .md changed outside is served, not refused with the heading tree', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    fs.writeFileSync(file, DOC + '\nA line added outside the session.\n')
    const again = await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    expectChangeServed(again)
  })
})

// HAND-DERIVED: the shape the P29 report describes for a very large Copilot `view` (a short preview and the path of the saved full text); no capture of a view over 100 KB exists yet, so the wording is invented and only its size relative to the file is the premise.
const PREVIEW_TEXT = DOC.slice(0, 480) + '\n[Output too large to read at once. Saved to: C:/Users/dev/AppData/Local/Temp/copilot-tool-output-1234.txt]'

/** The post event of a whole Copilot `view` whose result reached the model as `text`, a plain string, under the bridge's marker. */
function copilotViewDelivered(sid: string, filePath: string, text: string): HookEvent {
  const toolInput: Record<string, unknown> = { file_path: filePath }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput, tool_response: text, _tg_harness: 'copilot_cli' } }
}

describe('a Copilot view answered with a short preview is not recorded as the whole file', () => {
  it('a preview-only whole view, then a ranged view of the rest, is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    await asHook(sid, () => postReadHandler(copilotViewDelivered(sid, file, PREVIEW_TEXT)))
    const rest = await asHook(sid, () => preReadHandler(copilotView(sid, file, [801, 1000])))
    expectServed(rest)
  })

  it('a whole view delivered in full, then a repeat whole view, is still refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    await asHook(sid, () => postReadHandler(copilotViewDelivered(sid, file, DOC)))
    const repeat = await asHook(sid, () => preReadHandler(copilotView(sid, file)))
    expect(repeat.hookType === 'deny' || shownText(repeat).length > 0).toBe(true)
  })
})
