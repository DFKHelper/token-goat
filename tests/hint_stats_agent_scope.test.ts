import { afterEach, describe, expect, it } from 'vitest'

import { getDb } from '../src/db.js'
import { globalDbPath } from '../src/constants.js'
import { applyHintTracking, classifyReadHint, resolvePendingHintsForEvent } from '../src/hint_stats.js'
import type { HookEvent } from '../src/hook_registry.js'
import { contextOutput } from '../src/hooks_common.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'

// Provenance: HAND-DERIVED. Claude Code gives a subagent's hook payload the parent's session_id and its own agent_id (see src/hook_registry.ts::sessionStateKey and src/relay.ts, which reads agent_id); Copilot CLI sends no agent id.

const HINT_PATH = 'c:/tgwt/r397s/fixtures/agent-scope/big.ts'

function nonce(): string {
  return `hsa${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function event(eventName: 'pre_tool_use' | 'post_tool_use', sessionId: string, agentId: string | undefined, toolUseId: string, harness: 'claude' | 'copilot_cli' = 'claude'): HookEvent {
  const raw = { tool_name: harness === 'claude' ? 'Read' : 'view', tool_input: harness === 'claude' ? { file_path: HINT_PATH } : { path: HINT_PATH }, session_id: sessionId, tool_response: { content: 'stub' }, ...(agentId === undefined ? {} : { agent_id: agentId }), ...(harness === 'claude' ? { tool_use_id: toolUseId } : {}) }
  return buildEvent(eventName, normalizePayload(raw, harness))
}

function emit(pre: HookEvent): void {
  applyHintTracking(pre, contextOutput('This file was already read in this session. If its content is already in your context, continue without another read.', [HINT_PATH]), classifyReadHint)
}

function row(sessionId: string): { resolved: number; acted_on: number } | undefined {
  return getDb(globalDbPath()).prepare(`SELECT resolved, acted_on FROM hint_emissions WHERE session_id = ?`).get(sessionId) as { resolved: number; acted_on: number } | undefined
}

describe('a suppression hint is scored against the agent it was shown to', () => {
  afterEach(() => {
    clearModuleCaches()
  })

  it('another agent of the same session reading the path is not defiance of this agent', () => {
    const sid = nonce()
    emit(event('pre_tool_use', sid, 'agent-a', 'toolu_a1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, 'agent-a', 'toolu_a1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, 'agent-b', 'toolu_b1'))
    expect(row(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('the same agent re-reading the path still books defiance', () => {
    const sid = nonce()
    emit(event('pre_tool_use', sid, 'agent-a', 'toolu_a1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, 'agent-a', 'toolu_a1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, 'agent-a', 'toolu_a2'))
    expect(row(sid)).toMatchObject({ resolved: 1, acted_on: 0 })
  })

  it('a subagent reading the path is not defiance of a hint the main agent was shown', () => {
    const sid = nonce()
    emit(event('pre_tool_use', sid, undefined, 'toolu_m1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, undefined, 'toolu_m1'))
    resolvePendingHintsForEvent(event('post_tool_use', sid, 'agent-b', 'toolu_b1'))
    expect(row(sid)).toMatchObject({ resolved: 0, acted_on: 0 })
  })

  it('with no agent id on the host the present session-wide scoring stays (Claude Code main agent and Copilot CLI)', () => {
    const claude = nonce()
    emit(event('pre_tool_use', claude, undefined, 'toolu_m1'))
    resolvePendingHintsForEvent(event('post_tool_use', claude, undefined, 'toolu_m1'))
    resolvePendingHintsForEvent(event('post_tool_use', claude, undefined, 'toolu_m2'))
    expect(row(claude)).toMatchObject({ resolved: 1, acted_on: 0 })
    const copilot = nonce()
    emit(event('pre_tool_use', copilot, undefined, '', 'copilot_cli'))
    resolvePendingHintsForEvent(event('post_tool_use', copilot, undefined, '', 'copilot_cli'))
    resolvePendingHintsForEvent(event('post_tool_use', copilot, undefined, '', 'copilot_cli'))
    expect(row(copilot)).toMatchObject({ resolved: 1, acted_on: 0 })
  })
})
