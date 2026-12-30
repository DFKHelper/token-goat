// A tool that writes is never judged read-only by its name alone: its input counts, and so do common writing verbs. FORMAT-DERIVED: tool names and input keys from each server's public tool list. mysql_query (sql) from benborla/mcp-server-mysql; kubectl_context (operation: get|list|set) from Flux159/mcp-server-kubernetes; mark_all_notifications_read, list_notifications, get_issue, list_pull_requests, search_code from github/github-mcp-server. Results are made-up text. Driven through relayInProcess, pre then post, in the shipped order.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'
import { isMcpReadOnly } from '../src/mcp_cache.js'

const DENIED = /"permissionDecision":\s*"deny"|"decision":\s*"block"/i
const TEXT = 'row one ok\nrow two ok\n'.repeat(6)

let project: string
let seq = 0

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'tg-mcpv-'))
})

afterEach(() => {
  rmSync(project, { recursive: true, force: true })
})

async function call(sid: string, tool: string, input: Record<string, unknown>, text = TEXT): Promise<string> {
  seq += 1
  const base = { session_id: sid, cwd: project, permission_mode: 'default', tool_name: tool, tool_input: input, tool_use_id: `toolu_v_${seq}` }
  const pre = await relayInProcess('pre_tool_use', { ...base, hook_event_name: 'PreToolUse' })
  await relayInProcess('post_tool_use', { ...base, hook_event_name: 'PostToolUse', tool_response: { content: [{ type: 'text', text }] } })
  return pre
}

describe('a call whose input writes', () => {
  it('runs again when an identical INSERT is repeated', async () => {
    const sid = `mcpv-${Date.now()}-a`
    const input = { sql: 'INSERT INTO t (a) VALUES (1)' }
    await call(sid, 'mcp__mysql__mysql_query', input)
    expect(await call(sid, 'mcp__mysql__mysql_query', input)).not.toMatch(DENIED)
  })

  it('judges a statement text, an operation text and a mutation by the input', () => {
    expect(isMcpReadOnly('mcp__mysql__mysql_query', { sql: 'UPDATE t SET a = 1' })).toBe(false)
    expect(isMcpReadOnly('mcp__db__run_statement_query', { statement: 'delete from t' })).toBe(false)
    expect(isMcpReadOnly('mcp__graph__query', { cypher: 'MATCH (n) DETACH DELETE n' })).toBe(false)
    expect(isMcpReadOnly('mcp__k8s__kubectl_context', { operation: 'set', name: 'prod' })).toBe(false)
    expect(isMcpReadOnly('mcp__api__get_data', { method: 'POST' })).toBe(false)
    expect(isMcpReadOnly('mcp__gql__query', { query: 'mutation { addStar(id: 1) { id } }' })).toBe(false)
  })

  it('keeps a plain read read-only', () => {
    expect(isMcpReadOnly('mcp__mysql__mysql_query', { sql: 'SELECT id FROM t WHERE a = 1' })).toBe(true)
    expect(isMcpReadOnly('mcp__k8s__kubectl_context', { operation: 'get' })).toBe(true)
    expect(isMcpReadOnly('mcp__k8s__kubectl_context', { operation: 'list' })).toBe(true)
    expect(isMcpReadOnly('mcp__docs__search_docs', { query: 'how to parse a config file' })).toBe(true)
  })
})

describe('a common writing verb in the tool name', () => {
  it('ends a stored listing: list_notifications after mark_all_notifications_read runs', async () => {
    const sid = `mcpv-${Date.now()}-b`
    await call(sid, 'mcp__github__list_notifications', { filter: 'default' })
    expect(await call(sid, 'mcp__github__list_notifications', { filter: 'default' })).toMatch(DENIED)
    await call(sid, 'mcp__github__mark_all_notifications_read', {}, 'marked')
    expect(await call(sid, 'mcp__github__list_notifications', { filter: 'default' })).not.toMatch(DENIED)
  })

  it.each([
    'mark', 'replace', 'edit', 'save', 'start', 'stop', 'switch', 'use', 'change', 'clear', 'enable', 'disable', 'install', 'assign', 'patch', 'put',
    'clone', 'submit', 'approve', 'reject', 'archive', 'restore', 'reset', 'upload', 'import', 'sync', 'trigger', 'retry', 'cancel', 'publish', 'send',
  ])('judges %s_item a write in snake, kebab and camel case', (verb) => {
    // A read word follows the verb so the name alone would otherwise pass as a read.
    expect(isMcpReadOnly(`mcp__srv__${verb}_item_read`, {})).toBe(false)
    expect(isMcpReadOnly(`mcp__srv__get_item_${verb}`, {})).toBe(false)
    expect(isMcpReadOnly(`mcp__srv__get_${verb}_item`, {})).toBe(false)
    expect(isMcpReadOnly(`mcp__srv__get-item-${verb}`, {})).toBe(false)
    expect(isMcpReadOnly(`mcp__srv__get_item_${verb.charAt(0).toUpperCase()}${verb.slice(1)}`, {})).toBe(false)
  })

  it('keeps get_issue, list_pull_requests and search_code answered from the store', async () => {
    const sid = `mcpv-${Date.now()}-c`
    for (const [tool, input] of [
      ['mcp__github__get_issue', { number: 7 }],
      ['mcp__github__list_pull_requests', { state: 'open' }],
      ['mcp__github__search_code', { query: 'parseConfig' }],
    ] as const) {
      await call(sid, tool, input)
      expect(await call(sid, tool, input)).toMatch(DENIED)
    }
  })
})
