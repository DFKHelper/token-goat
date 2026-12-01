import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-subagent-'))
const TEST_CONFIG_PATH = path.join(DATA_DIR, 'config.toml')

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => TEST_CONFIG_PATH }
})

// vi.mock is hoisted -- spy on recordStat while still calling through, as tests/hooks_write.test.ts does.
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return { ...original, recordStat: vi.fn((...args: unknown[]) => real(...args)) }
})

const { preWriteRewriteHandler } = await import('../src/hooks_write.js')
const { recordStat } = await import('../src/stats.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')

const FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-subagent-files-'))

// FORMAT-DERIVED: agent_id per src/relay.ts:77 and src/hook_registry.ts:19; no captured payload has it yet.
function subagentWriteEvent(filePath: string, content: string, sessionId = 'test'): HookEvent {
  return makeHookEvent({
    eventName: 'pre_tool_use',
    toolName: 'Write',
    toolInput: { file_path: filePath, content },
    sessionId,
    agentId: 'agent-fx4-subagent',
  })
}

function mainWriteEvent(filePath: string, content: string): HookEvent {
  return makeHookEvent({
    eventName: 'pre_tool_use',
    toolName: 'Write',
    toolInput: { file_path: filePath, content },
    sessionId: 'test',
  })
}

/** N distinct newline-terminated lines, `line 0` through `line N-1`. */
function makeLines(n: number): string {
  const lines: string[] = []
  for (let i = 0; i < n; i++) lines.push(`line ${i}`)
  return lines.join('\n') + '\n'
}

/** The 40-line body with lines 10 and 30 changed: 38 of 40 lines (95%) unchanged. */
function nearIdentical40(): string {
  return makeLines(40).replace('line 10\n', 'CHANGED line 10\n').replace('line 30\n', 'CHANGED line 30\n')
}

beforeEach(() => {
  clearModuleCaches()
  vi.mocked(recordStat).mockClear()
  try { fs.unlinkSync(TEST_CONFIG_PATH) } catch { /* ok */ }
})

describe('a subagent full rewrite of a mostly-unchanged file', () => {
  it('(a) is refused once with a deny that names Edit and the identical retry', async () => {
    const target = path.join(FILES_DIR, 'subagent-40.txt')
    fs.writeFileSync(target, makeLines(40))

    const result = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40()))

    expect(result.hookType).toBe('deny')
    expect(JSON.stringify(result)).toContain('send the changed lines with Edit')
    expect(JSON.stringify(result)).toContain('an identical retry passes')
    expect(vi.mocked(recordStat).mock.calls.some((c) => c[0] === 'write_rewrite_hint' && String(c[4]).includes('subagent=deny'))).toBe(true)
  })

  it('(b) lets the identical retry through', async () => {
    const target = path.join(FILES_DIR, 'subagent-retry-40.txt')
    fs.writeFileSync(target, makeLines(40))
    await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40()))

    const retry = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40()))

    expect(retry.hookType).toBe('pass')
  })

  it('(c) keeps the main-session advisory as context, never a deny, on every repeat', async () => {
    const target = path.join(FILES_DIR, 'main-40.txt')
    fs.writeFileSync(target, makeLines(40))

    const first = await preWriteRewriteHandler(mainWriteEvent(target, nearIdentical40()))
    const second = await preWriteRewriteHandler(mainWriteEvent(target, nearIdentical40()))

    expect(first.hookType).toBe('context')
    expect(second.hookType).toBe('context')
  })

  it('(d) passes a subagent Write of a brand-new file', async () => {
    const target = path.join(FILES_DIR, 'brand-new-subagent.txt')

    const result = await preWriteRewriteHandler(subagentWriteEvent(target, makeLines(40)))

    expect(result.hookType).toBe('pass')
  })

  it('(d) passes a subagent Write of a file below write_rewrite_min_lines', async () => {
    const target = path.join(FILES_DIR, 'subagent-10.txt')
    fs.writeFileSync(target, makeLines(10))

    const result = await preWriteRewriteHandler(subagentWriteEvent(target, makeLines(10).replace('line 4\n', 'CHANGED line 4\n')))

    expect(result.hookType).toBe('pass')
  })

  it('(e) denies an identical rewrite once per session, not once per process', async () => {
    const target = path.join(FILES_DIR, 'subagent-sessions-40.txt')
    fs.writeFileSync(target, makeLines(40))

    const first = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40(), 'session-a'))
    const retry = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40(), 'session-a'))
    const otherSession = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40(), 'session-b'))
    const otherRetry = await preWriteRewriteHandler(subagentWriteEvent(target, nearIdentical40(), 'session-b'))

    expect(first.hookType, 'session A is denied once').toBe('deny')
    expect(retry.hookType, 'the identical retry in session A passes').toBe('pass')
    expect(otherSession.hookType, 'session B gets its own first deny').toBe('deny')
    expect(otherRetry.hookType, 'the identical retry in session B passes').toBe('pass')
  })
})
