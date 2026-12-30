/** A hint that hints.quiet_hours dropped is not counted as given. Provenance: HAND-DERIVED. The window is written around the pinned instant by tests/helpers/quiet_hours.ts; the triggers are the ones tests/hints_quiet_hours_kept_for_after.test.ts already pins, and the count is read from the recordStat calls themselves. */
import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, recordStat: vi.fn() }
})

import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { recordStat } from '../src/stats.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { pinClockAndWindow, releaseClockAndWindow } from './helpers/quiet_hours.js'

const NOON = new Date(2026, 0, 15, 12, 0, 0)

function hintsBooked(): number {
  return (recordStat as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => c[0] === 'session_hint').length
}

beforeEach(() => {
  vi.mocked(recordStat).mockClear()
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_BASH_COMPRESS']
  releaseClockAndWindow()
})

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

// CAPTURE: the Bash envelope and tool_response keys are Claude Code's, recorded in tests/hooks_real_harness_payload_shape.test.ts.
function bashEvent(sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use'): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: 'ok', stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

describe('a note hints.quiet_hours drops is not booked as a hint given', () => {
  it('the structural navigation note after a read of a long source file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quiet-stat-nav-'))
    try {
      const content = Array.from({ length: 200 }, (_, i) => `const x${i} = ${i}`).join('\n') + '\n'
      const file = path.join(dir, 'long.ts')
      fs.writeFileSync(file, content)
      const event = makeHookEvent({ eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: `quiet-stat-nav-${process.pid}`, raw: { tool_response: content } })
      pinClockAndWindow(NOON, 'inside')
      expect(postReadHandler(event).hookType).toBe('pass')
      expect(hintsBooked()).toBe(0)
      pinClockAndWindow(NOON, 'outside')
      const rewritten = Array.from({ length: 200 }, (_, i) => `const y${i} = ${i + 1}`).join('\n') + '\n'
      fs.writeFileSync(file, rewritten)
      expect(postReadHandler({ ...event, sessionId: `quiet-stat-nav-b-${process.pid}`, raw: { tool_response: rewritten } }).hookType).toBe('context')
      expect(hintsBooked()).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the unscoped test-run budget note', () => {
    process.env['TOKEN_GOAT_BASH_COMPRESS'] = '0'
    const event = makeHookEvent({ toolName: 'Bash', toolInput: { command: 'pytest' }, sessionId: `quiet-stat-bash-${process.pid}` })
    pinClockAndWindow(NOON, 'inside')
    expect(preBashHandler(event).hookType).toBe('pass')
    expect(hintsBooked()).toBe(0)
    pinClockAndWindow(NOON, 'outside')
    expect(preBashHandler(event).hookType).toBe('context')
    expect(hintsBooked()).toBe(1)
  })

  it('the repeated token-goat read note', async () => {
    const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quiet-stat-cli-')))
    try {
      fs.writeFileSync(path.join(root, 'x.ts'), 'export function foo(): number { return 1 }\n')
      const sid = `quiet-stat-cli-${process.pid}`
      const command = 'token-goat read x.ts::foo'
      await asHook(sid, () => postBashHandler(bashEvent(sid, root, command, 'post_tool_use')))
      vi.mocked(recordStat).mockClear()
      pinClockAndWindow(NOON, 'inside')
      expect((await asHook(sid, () => preBashHandler(bashEvent(sid, root, command, 'pre_tool_use')))).hookType).toBe('pass')
      expect(hintsBooked()).toBe(0)
      pinClockAndWindow(NOON, 'outside')
      const out = await asHook(sid, () => preBashHandler(bashEvent(sid, root, command, 'pre_tool_use')))
      expect(out.hookType).toBe('context')
      expect(hintsBooked()).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
