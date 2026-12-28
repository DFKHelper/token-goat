// Qwen Code answers a ranged read it cut short with `Showing lines X-Y of N total lines.`; the lines booked as served are those it names, not the window that was asked for. Fixture: FORMAT-DERIVED from qwen-code 0.24.7 read-file (the header wording and the 0-based `offset`), the same source tools in src/hooks_read_slice.ts cite; the file text is HAND-DERIVED.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { normalizePayload } from '../src/hooks_cli.js'
import { postReadCut } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileLineRanges } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { preReadHandler } from '../src/hooks_read.js'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function payload(ws: string, sid: string, input: Record<string, unknown>, llmContent?: string): Record<string, unknown> {
  const base = { session_id: sid, cwd: ws, permission_mode: 'default', tool_name: 'read_file', tool_input: input, tool_use_id: 'tu-1', tool_call_id: 'call-1' }
  return llmContent === undefined ? base : { ...base, tool_response: { llmContent, returnDisplay: '' }, duration_ms: 5 }
}

async function readOnce(llmContent: string, offset: number, limit: number): Promise<ReadonlyArray<readonly [number, number]>> {
  clearModuleCaches()
  const ws = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-qwen-cut-')))
  dirs.push(ws)
  const file = `${ws}/big.txt`
  fs.writeFileSync(file, Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
  const sid = `s-qwen-cut-${process.pid}-${Math.random().toString(36).slice(2)}`
  const input = { file_path: file, offset, limit }
  loadSessionState(sid)
  try {
    preReadHandler(buildEvent('pre_tool_use', normalizePayload(payload(ws, sid, input), 'qwen')))
    await postReadCut(buildEvent('post_tool_use', normalizePayload(payload(ws, sid, input, llmContent), 'qwen')))
    return getFileLineRanges(file)
  } finally {
    saveSessionState(sid)
  }
}

const body = (from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`).join('\n')

describe('a Qwen ranged read it cut short books the lines its header names', () => {
  it('asked 501-1100, shown 501-780: only 501-780 stand as served', async () => {
    const text = `Showing lines 501-780 of 3000 total lines.\n\n---\n\n${body(501, 780)}`
    expect(await readOnce(text, 500, 600)).toEqual([[501, 780]])
  })

  it('a ranged read the host answered in full keeps the window asked for', async () => {
    const text = `Showing lines 501-600 of 3000 total lines.\n\n---\n\n${body(501, 600)}`
    expect(await readOnce(text, 500, 100)).toEqual([[501, 600]])
  })
})
