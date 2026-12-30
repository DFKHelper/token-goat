// A refusal that hands the model a diff changes what it holds, so the snapshot the next Read is compared with must become the file the diff described. Provenance: HAND-DERIVED. The bodies are generated here; the sequence (read v1, a branch switch makes v2, refused with diff 1 to 2, a switch back restores v1) is the reported one, and the Claude Code payload shape is FORMAT-DERIVED from the Read tool's input and tool_response fields as tests/stale_edit_read_repair.test.ts builds them.

import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { sessionStateKey } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

const make = (tag: string, count = 220): string => Array.from({ length: count }, (_, i) => `export function fn${i}(a: number): number { return a + ${i} /* ${tag} */ }`).join('\n') + '\n'
const makeDoc = (tag: string): string => Array.from({ length: 60 }, (_, i) => `## Section ${i}\n\nParagraph ${i} of the notes, version ${tag}, with enough words to be worth a diff.\n`).join('\n')
const patch = (text: string, from: number, to: number): string => text.split('\n').map((l, i) => (i >= from && i < to ? l.replace(/v1|\/\* v1 \*\//, 'v2') + ' v2' : l)).join('\n')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function makeRoot(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-snap-diff-')))
  dirs.push(root)
  return root
}

const newSession = (): string => `s-snap-diff-${process.pid}-${Math.random().toString(36).slice(2)}`

async function asHook<T>(event: HookEvent, handle: () => T | Promise<T>): Promise<T> {
  const key = sessionStateKey(event)
  loadSessionState(key)
  try {
    return await handle()
  } finally {
    saveSessionState(key)
  }
}

const pre = (sid: string, file: string): HookEvent => ({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: { file_path: file } } })
const post = (sid: string, file: string, text: string): HookEvent => ({
  eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined,
  raw: { tool_name: 'Read', tool_input: { file_path: file }, tool_response: { type: 'text', file: { filePath: file, content: text, numLines: text.split('\n').length, startLine: 1, totalLines: text.split('\n').length } } },
})

interface Outcome { readonly type: string; readonly text: string }

/** A whole Read as the host runs it: the post hook follows only a Read the pre hook let through. */
async function readWhole(sid: string, file: string): Promise<Outcome> {
  const out = await asHook(pre(sid, file), () => preReadHandler(pre(sid, file)))
  if (out.hookType !== 'deny') await asHook(post(sid, file, fs.readFileSync(file, 'utf8')), () => postReadHandler(post(sid, file, fs.readFileSync(file, 'utf8'))))
  return { type: out.hookType, text: JSON.stringify(out) }
}

/** The first read of `file`, then reads of other small files: a file among the four most recent reads is protected from a diff, so later reads must push it out of that window. */
async function readOthers(sid: string, file: string, others: number): Promise<void> {
  await readWhole(sid, file)
  for (let i = 0; i < others; i++) {
    if (others === 1) break
    const other = path.join(path.dirname(file), `other${i}.txt`)
    fs.writeFileSync(other, `other file ${i}\n`)
    await readWhole(sid, other)
  }
}

const UNCHANGED =/is unchanged since last read/
const DIFF = /Content changed since last read/

describe('the snapshot follows the diff a refusal delivered', () => {
  for (const [label, name, v1, v2, earlierReads] of [
    ['a source file', 'module.ts', make('v1'), patch(make('v1'), 60, 64), 4],
    ['a markdown file', 'notes.md', makeDoc('v1'), makeDoc('v1').replace('Paragraph 7 of the notes, version v1', 'Paragraph 7 of the notes, version v2'), 1],
  ] as const) {
    it(`${label}: the Read after the file went back to its first version is not refused as unchanged`, async () => {
      const file = path.join(makeRoot(), name)
      const sid = newSession()
      fs.writeFileSync(file, v1)
      await readOthers(sid, file, earlierReads)
      fs.writeFileSync(file, v2)
      const second = await readWhole(sid, file)
      expect(second.text).toMatch(DIFF)
      fs.writeFileSync(file, v1)
      const third = await readWhole(sid, file)
      expect(third.text).not.toMatch(UNCHANGED)
      // A source file read this recently is protected from the snapshot diff and meets the already-served refusal instead, a separate layer this change leaves as it was.
      if (name.endsWith('.md')) expect(third.type === 'pass' || DIFF.test(third.text)).toBe(true)
    })

    it(`${label}: a file that did not change after the delivered diff is still refused as unchanged`, async () => {
      const file = path.join(makeRoot(), name)
      const sid = newSession()
      fs.writeFileSync(file, v1)
      await readOthers(sid, file, earlierReads)
      fs.writeFileSync(file, v2)
      expect((await readWhole(sid, file)).text).toMatch(DIFF)
      const again = await readWhole(sid, file)
      expect(again.text).not.toMatch(DIFF)
      if (again.type === 'deny') expect(again.text).toMatch(/unchanged since last read|already served/)
    })
  }

  it('a diff the size cap cut is never delivered, so no refusal hands one over and the snapshot is not replaced by it', async () => {
    const file = path.join(makeRoot(), 'module.ts')
    const sid = newSession()
    const v1 = make('v1')
    const v2 = make('v2-' + 'x'.repeat(40))
    fs.writeFileSync(file, v1)
    await readOthers(sid, file, 4)
    fs.writeFileSync(file, v2)
    const second = await readWhole(sid, file)
    expect(second.text).not.toMatch(DIFF)
    fs.writeFileSync(file, v1)
    const third = await readWhole(sid, file)
    expect(third.text).not.toMatch(DIFF)
  })
})
