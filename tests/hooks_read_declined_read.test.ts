import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { getRecentReadRanges } from '../src/read_range_evasion.js'
import { foldPath } from '../src/util.js'
import { buildEvent } from '../src/relay.js'
import { getFileLineRanges, getSessionFileEntry, wasFileFullyReadThisSession, wasFileReadThisSession } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// HAND-DERIVED: a markdown file of about 100 KB with a heading per section, the size and shape of the large .md read the first-read and repeat-read refusals act on. Payload shapes: Claude Code sends tool_name Read with file_path/offset/limit; Copilot CLI sends view with path/view_range (same shapes as tests/hint_own_post_scoring.test.ts and src/hooks_cli.ts's Copilot maps).
const DOC = Array.from({ length: 1600 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make the document a realistic size.\n`).join('\n')

// HAND-DERIVED: 3000 numbered lines (about 150 KB), a plain log the generic ranged-read path handles.
const LOG = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} of a plain text log with enough padding to be large`).join('\n')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function makeDoc(name = 'GUIDE.md', text = DOC): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-declined-read-')))
  dirs.push(root)
  const file = path.join(root, name)
  fs.writeFileSync(file, text)
  return file
}

function newSession(): string {
  return `s-declined-read-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

type Host = 'claude' | 'copilot_cli'

function readEvent(host: Host, eventName: 'pre_tool_use' | 'post_tool_use', sid: string, filePath: string, window?: [number, number]): HookEvent {
  // FORMAT-DERIVED: tests/fixtures/claude_code_2_1_348/read_post_tool_use.json; file.content holds the delivered lines themselves, so a window carries its own lines of the file.
  const delivered = window === undefined ? DOC : fs.readFileSync(filePath, 'utf8').split('\n').slice(window[0] - 1, window[1]).join('\n')
  const response = { tool_response: { type: 'text', file: { content: delivered } } }
  const raw: Record<string, unknown> = host === 'claude'
    ? { tool_name: 'Read', tool_input: window === undefined ? { file_path: filePath } : { file_path: filePath, offset: window[0], limit: window[1] - window[0] + 1 }, session_id: sid }
    : { tool_name: 'view', tool_input: window === undefined ? { path: filePath } : { path: filePath, view_range: window }, session_id: sid }
  return buildEvent(eventName, normalizePayload(eventName === 'post_tool_use' ? { ...raw, ...response } : raw, host))
}

describe.each<Host>(['claude', 'copilot_cli'])('a Read the user declined is not an already-read file (%s payloads)', (host) => {
  it('a declined whole Read, then the same Read, is not refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    expect(retry.hookType).not.toBe('deny')
  })

  it('a declined whole Read leaves the file unread to the session accessors', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    await asHook(sid, () => {
      expect(wasFileReadThisSession(file)).toBe(false)
      expect(wasFileFullyReadThisSession(file)).toBe(false)
    })
  })

  it('a delivered whole Read, then the same Read, is still refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    await asHook(sid, () => postReadHandler(readEvent(host, 'post_tool_use', sid, file)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    expect(repeat.hookType).toBe('deny')
  })

  it('a declined ranged Read books no line range, and a delivered one does', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [10, 60])))
    await asHook(sid, () => expect(getFileLineRanges(file)).toEqual([]))
    await asHook(sid, () => postReadHandler(readEvent(host, 'post_tool_use', sid, file, [10, 60])))
    await asHook(sid, () => expect(getFileLineRanges(file)).toEqual([[10, 60]]))
  })

  it('a declined ranged Read, then the same range, is not refused as already read', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [10, 60])))
    const retry = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [10, 60])))
    expect(retry.hookType).not.toBe('deny')
  })

  it('declined line-range Reads in a row never trip the paging refusals', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    const windows: Array<[number, number]> = [[1, 100], [101, 200], [201, 300], [301, 400], [401, 500]]
    for (const w of windows) {
      const out = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, w)))
      expect(out.hookType, `window ${w.join('-')}`).not.toBe('deny')
    }
  })

  it('delivered line-range Reads in a row still trip the paging refusal', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    const windows: Array<[number, number]> = [[1, 100], [5, 105]]
    const kinds: string[] = []
    for (const w of windows) {
      const out = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, w)))
      kinds.push(out.hookType)
      if (out.hookType !== 'deny') await asHook(sid, () => postReadHandler(readEvent(host, 'post_tool_use', sid, file, w)))
    }
    expect(kinds).toContain('deny')
  })

  it('a declined window leaves no recent range for the paging refusals to judge', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [1, 100])))
    expect(getRecentReadRanges(foldPath(normalizePath(file)))).toEqual([])
  })

  it('a declined window, then a heavily overlapping one, is not refused as overlapping paging', async () => {
    const file = makeDoc('run.log', LOG)
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [1, 100])))
    const retry = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [5, 105])))
    expect(retry.hookType).not.toBe('deny')
  })

  it.each([
    ['GUIDE.md', DOC],
    ['run.log', LOG],
    ['notes.txt', LOG],
    ['table.csv', LOG],
    ['data.json', JSON.stringify({ rows: Array.from({ length: 3000 }, (_, i) => ({ id: i, text: 'padding to make the file large' })) }, null, 1)],
  ])('a refused whole Read of %s books nothing, so the ranged Read after it passes', async (name, text) => {
    const file = makeDoc(name, text)
    const sid = newSession()
    const first = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    if (first.hookType === 'deny') {
      await asHook(sid, () => expect(wasFileReadThisSession(file)).toBe(false))
    }
    const ranged = await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file, [1, 40])))
    const text2 = ranged.hookType === 'deny' ? ranged.message : ''
    expect(text2).not.toMatch(/already read/)
  })

  it('a declined Read does not stack onto a later delivered one', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    await asHook(sid, () => preReadHandler(readEvent(host, 'pre_tool_use', sid, file)))
    await asHook(sid, () => postReadHandler(readEvent(host, 'post_tool_use', sid, file)))
    await asHook(sid, () => expect(getSessionFileEntry(file)?.readCount).toBe(1))
  })
})
