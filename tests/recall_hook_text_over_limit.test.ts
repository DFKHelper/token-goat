import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { MAX_CAPTURE_BYTES } from '../src/constants.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// Provenance: HAND-DERIVED. The hook texts are the ones tests/deny_outcomes.test.ts pins for a file under the limit; the over-limit text is what bash-output --file can serve for such a file (tests/recall_file_over_limit_ends.test.ts: only --tail and --head).
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function asHook<T>(sid: string, handle: () => T): T {
  loadSessionState(sid)
  try {
    return handle()
  } finally {
    saveSessionState(sid)
  }
}

/** The pre hook's answer for a first Read of tasks/abcd.output, a file of `size` bytes: the large-file refusal, or the quiet advisory for a small one. */
function firstReadAnswer(size: number): string {
  const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recall-hook-')))
  dirs.push(root)
  fs.mkdirSync(path.join(root, 'tasks'))
  const file = normalizePath(path.join(root, 'tasks', 'abcd.output'))
  const fd = fs.openSync(file, 'w')
  try {
    fs.ftruncateSync(fd, size)
    fs.writeSync(fd, Buffer.from('ok\n'), 0, 3, 0)
  } finally {
    fs.closeSync(fd)
  }
  const sid = `s-recall-hook-${process.pid}-${Math.random().toString(36).slice(2)}`
  const pre: HookEvent = { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined, raw: { cwd: root } }
  const answer = asHook(sid, () => preReadHandler(pre))
  if (answer.hookType === 'deny') return answer.message
  if (answer.hookType === 'context') return answer.context
  return ''
}

describe('the first-read answer for a session artifact names a recall that works for its size', () => {
  it('a small file names --tail and --grep', () => {
    const text = firstReadAnswer(1024)
    expect(text).toContain('--tail 50')
    expect(text).toContain('--grep PATTERN')
  })

  it('a file over the capture limit names --tail and --head only', () => {
    const text = firstReadAnswer(MAX_CAPTURE_BYTES + 1024)
    expect(text).toContain('--tail 50')
    expect(text).toContain('--head 50')
    expect(text).not.toContain('--grep')
    expect(text).not.toContain('--lines')
  })
})
