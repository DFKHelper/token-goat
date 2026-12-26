import { afterEach, describe, expect, it } from 'vitest'

import { getDb } from '../src/db.js'
import { globalDbPath } from '../src/constants.js'
import { applyHintTracking, classifyReadHint, logHintEmission, resolvePendingHintsForEvent } from '../src/hint_stats.js'
import type { HookEvent } from '../src/hook_registry.js'
import { contextOutput } from '../src/hooks_common.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'

// Scoring rows for the suppression hints (read_reread_dedup and its siblings). The row is emitted on pre_tool_use, and the hinted call's own post_tool_use event follows it before any later call; that own event must not be booked as the agent re-reading the file. Fixture provenance: the Claude Code payload shape is FORMAT-DERIVED from hooks_read.test.ts's Read events; the Copilot CLI payload is FORMAT-DERIVED from hooks_read.test.ts's copilotViewEvent (tool_name 'view', tool_input.path).

function nonce(): string {
  return `hsp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

const HINT_PATH = 'c:/tgwt/r394d/fixtures/own-post/big.ts'

interface RowState {
  resolved: number
  acted_on: number
}

function rowFor(sessionId: string): RowState | undefined {
  return getDb(globalDbPath())
    .prepare(`SELECT resolved, acted_on FROM hint_emissions WHERE session_id = ?`)
    .get(sessionId) as RowState | undefined
}

// Claude Code sends the same tool_use_id on a call's pre and post events, so a hinted call's own post event can be told apart from a parallel call's.
function claudeEvent(eventName: 'pre_tool_use' | 'post_tool_use', toolName: string, filePath: string, sessionId: string, toolUseId?: string): HookEvent {
  const raw = { tool_name: toolName, tool_input: { file_path: filePath }, session_id: sessionId, tool_response: { content: 'stub' }, ...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }) }
  return buildEvent(eventName, normalizePayload(raw, 'claude'))
}

function bashEvent(sessionId: string, command: string): HookEvent {
  return { eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId, agentId: undefined, raw: {} }
}

function copilotEvent(eventName: 'pre_tool_use' | 'post_tool_use', filePath: string, sessionId: string): HookEvent {
  const raw = { tool_name: 'view', tool_input: { path: filePath }, session_id: sessionId, tool_response: { content: 'stub' } }
  return buildEvent(eventName, normalizePayload(raw, 'copilot_cli'))
}

// The pre hook emits the re-read note through the real tracking chokepoint (applyHintTracking, which preReadHandler's wrapper calls), naming the file as its correlator the way quietContextOutput does.
function emitReread(pre: HookEvent): void {
  applyHintTracking(pre, contextOutput('This file was already read in this session. If its content is already in your context, continue without another read.', [HINT_PATH]), classifyReadHint)
}

describe('suppression-hint scoring: the hinted call own post event', () => {
  afterEach(() => {
    clearModuleCaches()
  })

  it('Claude Code: the hinted Read own post event does not book defiance', () => {
    const sid = nonce()
    emitReread(claudeEvent('pre_tool_use', 'Read', HINT_PATH, sid))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid))
    // Still pending: the own post event consumes one unit of window, and it is not a re-read.
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('Copilot CLI: the hinted view own post event does not book defiance', () => {
    const sid = nonce()
    emitReread(copilotEvent('pre_tool_use', HINT_PATH, sid))
    resolvePendingHintsForEvent(copilotEvent('post_tool_use', HINT_PATH, sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('Claude Code: the id on the pre event reaches the row, so its own post event is skipped by id', () => {
    const sid = nonce()
    emitReread(claudeEvent('pre_tool_use', 'Read', HINT_PATH, sid, 'toolu_own_05'))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid, 'toolu_own_05'))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('Claude Code: the id on the pre event lets a re-read after a refused call count, through applyHintTracking', () => {
    const sid = nonce()
    emitReread(claudeEvent('pre_tool_use', 'Read', HINT_PATH, sid, 'toolu_refused_03'))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid, 'toolu_next_04'))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('Claude Code: a re-read right after a refused hinted call counts as defiance', () => {
    const sid = nonce()
    // The hinted call was refused, so no post event of its own follows; the next call re-reads the file.
    logHintEmission('read_reread_dedup', sid, HINT_PATH, true, null, 'toolu_refused_01')
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid, 'toolu_next_02'))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('Claude Code: with two calls in flight, only the hinted call own post event is skipped', () => {
    const sid = nonce()
    logHintEmission('read_reread_dedup', sid, HINT_PATH, true, null, 'toolu_hinted_01')
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', 'c:/tgwt/r394d/fixtures/own-post/other.ts', sid, 'toolu_parallel_02'))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid, 'toolu_hinted_01'))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('a later Read of the same path after the own post event is still defiance', () => {
    const sid = nonce()
    emitReread(claudeEvent('pre_tool_use', 'Read', HINT_PATH, sid))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Bash', HINT_PATH, sid))
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', HINT_PATH, sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })
})

describe('suppression-hint defiance: path folding and tool kind', () => {
  it('a Windows-form Read of the hinted path is defiance (c:/ stored, C:\\ sent)', () => {
    const sid = nonce()
    logHintEmission('read_reread_dedup', sid, HINT_PATH, false)
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Read', 'C:\\tgwt\\r394d\\fixtures\\own-post\\big.ts', sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('a shell read of the Windows-form path is defiance', () => {
    const sid = nonce()
    logHintEmission('read_reread_dedup', sid, HINT_PATH, false)
    resolvePendingHintsForEvent(bashEvent(sid, 'type C:\\tgwt\\r394d\\fixtures\\own-post\\big.ts'))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('a double-quoted Windows path with a space in backslash form is defiance', () => {
    const sid = nonce()
    const spaced = 'c:/tgwt/r394d/fixtures/own-post/my dir/big.ts'
    logHintEmission('read_reread_dedup', sid, spaced, false)
    resolvePendingHintsForEvent(bashEvent(sid, 'type "C:\\tgwt\\r394d\\fixtures\\own-post\\my dir\\big.ts"'))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('a single-quoted path with a space in slash form is defiance', () => {
    const sid = nonce()
    const spaced = 'c:/tgwt/r394d/fixtures/own-post/my dir/big.ts'
    logHintEmission('read_reread_dedup', sid, spaced, false)
    resolvePendingHintsForEvent(bashEvent(sid, "type 'c:/tgwt/r394d/fixtures/own-post/my dir/big.ts'"))
    expect(rowFor(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('an Edit of the hinted path is not defiance', () => {
    const sid = nonce()
    logHintEmission('read_reread_dedup', sid, HINT_PATH, false)
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Edit', HINT_PATH, sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('a Write of the hinted path is not defiance', () => {
    const sid = nonce()
    logHintEmission('read_reread_dedup', sid, HINT_PATH, false)
    resolvePendingHintsForEvent(claudeEvent('post_tool_use', 'Write', HINT_PATH, sid))
    expect(rowFor(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })
})
