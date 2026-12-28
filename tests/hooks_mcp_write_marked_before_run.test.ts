// A write that timed out or failed never reaches the post hook, yet it may have landed: the pre hook marks it before it runs. HAND-DERIVED: tool names follow the mcp__server__tool shape (the form hooks_cli's Copilot canonicalization hands the relay), results are made-up text; the Claude Code rows carry tool_use_id and the Copilot CLI rows carry none, as that host sends none to the handler.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'

const DENIED = /"permissionDecision":\s*"deny"|"decision":\s*"block"/i
const TEXT = 'issue 1 open\nissue 2 open\n'.repeat(5)

let project: string
let seq = 0

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'tg-mcpwb-'))
})

afterEach(() => {
  rmSync(project, { recursive: true, force: true })
})

type Host = 'claude' | 'copilot'

function payload(host: Host, sid: string, tool: string, input: Record<string, unknown>): Record<string, unknown> {
  seq += 1
  return { session_id: sid, cwd: project, permission_mode: 'default', tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse', ...(host === 'claude' ? { tool_use_id: `toolu_w_${seq}` } : {}) }
}

async function listCall(host: Host, sid: string): Promise<string> {
  const base = payload(host, sid, 'mcp__tracker__list_issues', { repo: 'a/b' })
  const pre = await relayInProcess('pre_tool_use', base)
  await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: { content: [{ type: 'text', text: TEXT }] } })
  return pre
}

describe.each<Host>(['claude', 'copilot'])('a write that never reached its post hook (%s)', (host) => {
  it('lets the repeated list call run, since the write may have landed', async () => {
    const sid = `mcpwb-${host}-${process.pid}-a`
    await listCall(host, sid)
    expect(await listCall(host, sid)).toMatch(DENIED)
    // The create call timed out: only its pre hook ran.
    await relayInProcess('pre_tool_use', payload(host, sid, 'mcp__tracker__create_issue', { repo: 'a/b', title: 't' }))
    expect(await listCall(host, sid)).not.toMatch(DENIED)
  })

  it('keeps the mark when the write later reports back', async () => {
    const sid = `mcpwb-${host}-${process.pid}-b`
    await listCall(host, sid)
    const write = payload(host, sid, 'mcp__tracker__create_issue', { repo: 'a/b', title: 't' })
    await relayInProcess('pre_tool_use', write)
    await relayInProcess('post_tool_use', { ...write, hook_event_name: 'PostToolUse', tool_response: { content: [{ type: 'text', text: 'created' }] } })
    expect(await listCall(host, sid)).not.toMatch(DENIED)
  })

  it('does not mark a server for a read-only call of another server', async () => {
    const sid = `mcpwb-${host}-${process.pid}-c`
    await listCall(host, sid)
    await relayInProcess('pre_tool_use', payload(host, sid, 'mcp__other__create_issue', { title: 't' }))
    expect(await listCall(host, sid)).toMatch(DENIED)
  })
})
