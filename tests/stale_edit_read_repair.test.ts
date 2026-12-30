// A script changes a file the session read, the host's next Edit fails because its own record is old, and the Read that repairs it must pass: refusing it (a diff, "already served", a range lock) leaves the host's record old, so the Edit can never succeed. Provenance: the Claude Code error wording is FORMAT-DERIVED from tests/tool_error_class.test.ts (File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.); payload keys are FORMAT-DERIVED from tests/edit_refusal_allows_read.test.ts; the Copilot CLI shapes are HAND-DERIVED from the adapter's input map as that file derives them, and Copilot CLI's edit tool is not known to send a changed-since-read failure at all.

import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { sessionStateKey } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { loadNearMiss, postToolUseFailureWithExtras } from '../src/hooks_tool_failure.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

const STALE = '<tool_use_error>File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.</tool_use_error>'
const NEVER_READ = '<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>'
const NOT_FOUND = '<tool_use_error>String to replace not found in file.</tool_use_error>'
const NO_MATCH = 'No match found for old_str'

const lines = (tag: string): string[] => Array.from({ length: 220 }, (_, i) => `export function fn${i}(a: number): number { return a + ${i} /* ${tag} */ }`)
const BODY = lines('v1').join('\n') + '\n'
const CHANGED = lines('v1').map((l, i) => (i >= 60 && i < 64 ? l.replace('v1', 'changed by a script') : l)).join('\n') + '\n'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout, so the files are not treated as temp paths. */
function makeRoot(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-stale-edit-')))
  dirs.push(root)
  return root
}

const newSession = (): string => `s-stale-edit-${process.pid}-${Math.random().toString(36).slice(2)}`

/** One load, handle and save per hook call, under the key the event's agent uses, as relay.ts runs it. */
async function asHook<T>(event: HookEvent, handle: () => T | Promise<T>): Promise<T> {
  const key = sessionStateKey(event)
  loadSessionState(key)
  try {
    return await handle()
  } finally {
    saveSessionState(key)
  }
}

type Window = [number, number] | undefined
interface Shapes {
  readonly read: (file: string, window: Window) => HookEvent
  readonly done: (file: string, text: string, window: Window) => HookEvent
  readonly failure: (file: string, error: string) => HookEvent
}

const claude = (sid: string, agentId?: string): Shapes => {
  const input = (file: string, window: Window): Record<string, unknown> => (window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 })
  return {
    read: (file, window) => ({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: input(file, window), sessionId: sid, agentId, raw: { tool_name: 'Read', tool_input: input(file, window) } }),
    done: (file, text, window) => ({
      eventName: 'post_tool_use', toolName: 'Read', toolInput: input(file, window), sessionId: sid, agentId,
      raw: { tool_name: 'Read', tool_input: input(file, window), tool_response: { type: 'text', file: { filePath: file, content: text, numLines: text.split('\n').length, startLine: window?.[0] ?? 1, totalLines: 221 } } },
    }),
    failure: (file, error) => {
      const toolInput = { file_path: file, old_string: 'a + 61 ', new_string: 'x' }
      return { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: sid, agentId, raw: { tool_name: 'Edit', tool_input: toolInput, error } }
    },
  }
}

const copilot = (sid: string): Shapes => ({
  read: (file, window) => {
    const toolInput: Record<string, unknown> = window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 }
    return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { toolName: 'view', toolArgs: window === undefined ? { path: file } : { path: file, view_range: window } } }
  },
  done: (file, text, window) => {
    const toolInput: Record<string, unknown> = window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 }
    return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { toolName: 'view', toolArgs: window === undefined ? { path: file } : { path: file, view_range: window }, toolResult: { resultType: 'success', textResultForLlm: text } } }
  },
  failure: (file, error) => {
    const toolInput = { file_path: file, old_string: 'a + 61 ', new_string: 'x' }
    return { eventName: 'post_tool_use_failure', toolName: 'Edit', toolInput, sessionId: sid, agentId: undefined, raw: { toolName: 'edit', toolArgs: { path: file, old_str: 'a + 61 ', new_str: 'y' }, error } }
  },
})

const slice = (text: string, window: Window): string => (window === undefined ? text : text.split('\n').slice(window[0] - 1, window[1]).join('\n'))

/** A Read as the host runs it: the post hook follows only a Read the pre hook let through. */
async function read(shapes: Shapes, file: string, window: Window, onDisk: string): Promise<string> {
  const out = await asHook(shapes.read(file, window), () => preReadHandler(shapes.read(file, window)))
  if (out.hookType !== 'deny') await asHook(shapes.done(file, slice(onDisk, window), window), () => postReadHandler(shapes.done(file, slice(onDisk, window), window)))
  return out.hookType
}

/** Three separate small ranges delivered, then the whole file: four reads on record, each delivered, so no refusal has yet spent its one per-file allowance. */
async function sessionWithReads(shapes: Shapes, file: string): Promise<void> {
  for (const window of [[1, 10], [100, 110], [200, 210]] as [number, number][]) await read(shapes, file, window, BODY)
  await read(shapes, file, undefined, BODY)
}

async function fail(shapes: Shapes, file: string, error: string): Promise<void> {
  await loadNearMiss()
  const event = shapes.failure(file, error)
  await asHook(event, () => postToolUseFailureWithExtras(event))
}

async function setup(): Promise<{ file: string; sid: string }> {
  const root = makeRoot()
  const file = path.join(root, 'module.ts')
  fs.writeFileSync(file, BODY)
  return { file, sid: newSession() }
}

describe('Claude Code: a Read after a failed Edit on a file the session read and a script changed', () => {
  it('is refused today without a failed edit (the control for the rows below)', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('deny')
  })

  it('passes a ranged Read after a changed-since-read failure, with four earlier reads', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, STALE)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('pass')
  })

  it('passes a whole Read after a changed-since-read failure, with four earlier reads', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, STALE)
    expect(await read(c, file, undefined, CHANGED)).toBe('pass')
  })

  it('passes a Read after a never-read failure of a file the session had read', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, NEVER_READ)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('pass')
  })

  it('refuses the second repeat after the delivered Read, as today', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, STALE)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('pass')
    expect(await read(c, file, [100, 110], CHANGED)).toBe('deny')
  })

  it('stays open when the host never ran the passed Read (no post event)', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, STALE)
    const first = await asHook(c.read(file, [100, 110]), () => preReadHandler(c.read(file, [100, 110])))
    const second = await asHook(c.read(file, [100, 110]), () => preReadHandler(c.read(file, [100, 110])))
    expect(first.hookType).toBe('pass')
    expect(second.hookType).toBe('pass')
  })

  it('refuses after a failed edit for another reason (text not found), as today', async () => {
    const { file, sid } = await setup()
    const c = claude(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, NOT_FOUND)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('deny')
  })

  it('a failure on one file leaves another changed file refused', async () => {
    const { file, sid } = await setup()
    const other = path.join(path.dirname(file), 'other.ts')
    fs.writeFileSync(other, BODY)
    const c = claude(sid)
    await sessionWithReads(c, file)
    await sessionWithReads(c, other)
    fs.writeFileSync(file, CHANGED)
    fs.writeFileSync(other, CHANGED)
    await fail(c, file, STALE)
    expect(await read(c, other, [100, 110], CHANGED)).toBe('deny')
  })

  it('a mark set by one agent does not open the file for another agent', async () => {
    const { file, sid } = await setup()
    const a = claude(sid, 'agent-a')
    const b = claude(sid, 'agent-b')
    await sessionWithReads(a, file)
    await sessionWithReads(b, file)
    fs.writeFileSync(file, CHANGED)
    await fail(a, file, STALE)
    expect(await read(b, file, [100, 110], CHANGED)).toBe('deny')
    expect(await read(a, file, [100, 110], CHANGED)).toBe('pass')
  })
})

describe('size protection stays after a failed edit', () => {
  it('still denies a whole Read of a very large file after a never-read failure, and passes a small window of it', async () => {
    const root = makeRoot()
    const file = path.join(root, 'huge.ts')
    const huge = 'export const filler = 1 // padding to push the file over the large-file deny size\n'.repeat(9000)
    fs.writeFileSync(file, huge)
    const c = claude(newSession())
    await fail(c, file, NEVER_READ)
    expect(await read(c, file, undefined, huge)).toBe('deny')
    expect(await read(c, file, [1, 20], huge)).toBe('pass')
  })
})

describe('Copilot CLI: a view after a failed edit', () => {
  it('Copilot CLI sends no changed-since-read failure, so a failure it does send (no match) leaves a view refused', async () => {
    const { file, sid } = await setup()
    const c = copilot(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, NO_MATCH)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('deny')
  })

  it('a changed-since-read failure in the Copilot CLI payload shape (not known to be sent) passes the next view', async () => {
    const { file, sid } = await setup()
    const c = copilot(sid)
    await sessionWithReads(c, file)
    fs.writeFileSync(file, CHANGED)
    await fail(c, file, STALE)
    expect(await read(c, file, [100, 110], CHANGED)).toBe('pass')
  })
})
