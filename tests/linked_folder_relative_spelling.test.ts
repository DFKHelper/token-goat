/** A file named by its short relative path counts as kept (post_compact) and as touched (waste) when the working folder is a link to the folder holding it. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { dataDir } from '../src/constants.js'
import { getDb } from '../src/db.js'
import type { HookEvent } from '../src/hook_registry.js'
import { postCompactHandler } from '../src/hooks_compact.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileRead } from '../src/session.js'
import { costPerCall, neverTouchedAgain, parseTranscript } from '../src/waste.js'

// HAND-DERIVED: the folder, the link and the file are made here with fs.mkdtempSync and fs.symlinkSync(target, link, 'junction'); the expected verdicts follow from "src/a.ts names the file inside the folder the link points at", not from the matcher.

let dir = ''
let real = ''
let link = ''
let emptyPathDir = ''
const realPath = process.env['PATH']

beforeEach(() => {
  clearModuleCaches()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linked-spell-')))
  real = path.join(dir, 'real-proj')
  link = path.join(dir, 'link-proj')
  fs.mkdirSync(path.join(real, 'src'), { recursive: true })
  fs.mkdirSync(path.join(real, '.git'))
  fs.writeFileSync(path.join(real, 'src', 'linked-spell-a.ts'), 'x\n')
  fs.symlinkSync(real, link, 'junction')
  emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linked-spell-path-'))
  process.env['PATH'] = emptyPathDir
})

afterEach(() => {
  if (realPath === undefined) delete process.env['PATH']
  else process.env['PATH'] = realPath
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(emptyPathDir, { recursive: true, force: true })
  clearModuleCaches()
})

function latestDetail(): string {
  const db = getDb(path.join(dataDir(), 'global.db'))
  const rows = db.prepare("SELECT detail FROM stats WHERE kind = 'compact_summary' ORDER BY rowid DESC LIMIT 1").all() as Array<{ detail: string }>
  return rows[0]?.detail ?? ''
}

describe('a working folder that is a link to the project folder', () => {
  it('post_compact counts a file the summary names relative to the link', () => {
    recordFileRead(path.join(real, 'src', 'linked-spell-a.ts'))
    const event: HookEvent = {
      eventName: 'post_compact',
      toolName: undefined,
      toolInput: {},
      sessionId: 'linked-spell-compact',
      agentId: undefined,
      raw: { session_id: 'linked-spell-compact', trigger: 'auto', compact_summary: 'Edited `src/linked-spell-a.ts` and moved on.', cwd: link },
    }
    postCompactHandler(event)
    expect(latestDetail()).toContain('manifest_paths=1/1')
  })

  it('waste treats a later command naming the file relative to the link as touching it', () => {
    const abs = path.join(real, 'src', 'linked-spell-a.ts')
    const use = (id: string, name: string, input: unknown): unknown => ({ type: 'assistant', cwd: link, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
    const result = (id: string): unknown => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(40) }] } })
    const file = path.join(dir, 't.jsonl')
    const lines = [use('t1', 'Read', { file_path: abs }), result('t1'), use('t2', 'Bash', { command: 'cat src/linked-spell-a.ts' }), result('t2')]
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    expect(neverTouchedAgain(costPerCall(parseTranscript(file))).map((f) => f.filePath)).toEqual([])
  })
})
