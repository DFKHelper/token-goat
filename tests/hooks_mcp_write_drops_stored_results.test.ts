// A stored MCP result must stop being served once its server has been written to, and a browser server's page readers are never stored. HAND-DERIVED: tool names follow the mcp__server__tool shape, results are made-up text. Driven through relayInProcess, pre then post, in the shipped order.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'
import { isMcpReadOnly } from '../src/mcp_cache.js'

const DENIED = /"permissionDecision":\s*"deny"|"decision":\s*"block"/i

let project: string
let seq = 0

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'tg-mcpw-'))
})

afterEach(() => {
  rmSync(project, { recursive: true, force: true })
})

async function call(sid: string, tool: string, input: Record<string, unknown>, text: string): Promise<{ pre: string; post: string }> {
  seq += 1
  const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: tool, tool_input: input, tool_use_id: `toolu_m_${seq}` }
  const pre = await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
  const post = await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: { content: [{ type: 'text', text }] } })
  return { pre, post }
}

describe('a stored MCP result after a write to the same server', () => {
  it('is not offered once a call to that server that is not read-only has run', async () => {
    const sid = `mcpw-${Date.now()}-a`
    await call(sid, 'mcp__tracker__list_issues', { repo: 'a/b' }, 'issue 1 open\nissue 2 open\n'.repeat(5))
    const same = await call(sid, 'mcp__tracker__list_issues', { repo: 'a/b' }, 'issue 1 open\nissue 2 open\n'.repeat(5))
    expect(same.pre).toMatch(DENIED)
    await call(sid, 'mcp__tracker__close_issue', { repo: 'a/b', number: 1 }, 'closed')
    const after = await call(sid, 'mcp__tracker__list_issues', { repo: 'a/b' }, 'issue 2 open\n'.repeat(5))
    expect(after.pre).not.toMatch(DENIED)
  })

  it('stays offered after a write to another server', async () => {
    const sid = `mcpw-${Date.now()}-b`
    await call(sid, 'mcp__tracker__list_issues', { repo: 'a/b' }, 'issue 1 open\nissue 2 open\n'.repeat(5))
    await call(sid, 'mcp__other__close_issue', { number: 1 }, 'closed')
    const again = await call(sid, 'mcp__tracker__list_issues', { repo: 'a/b' }, 'issue 1 open\nissue 2 open\n'.repeat(5))
    expect(again.pre).toMatch(DENIED)
  })
})

describe('isMcpReadOnly', () => {
  it('says no to resolving a review thread and to a browser server page reader, yes to a library lookup', () => {
    expect(isMcpReadOnly('mcp__github__resolve_review_thread', {})).toBe(false)
    expect(isMcpReadOnly('mcp__context7__resolve-library-id', {})).toBe(true)
    expect(isMcpReadOnly('mcp__test__resolve_ref', {})).toBe(true)
    expect(isMcpReadOnly('mcp__claude-in-chrome__read_page', {})).toBe(false)
    expect(isMcpReadOnly('mcp__claude-in-chrome__get_page_text', {})).toBe(false)
    expect(isMcpReadOnly('mcp__tracker__get_page', {})).toBe(true)
  })
})
