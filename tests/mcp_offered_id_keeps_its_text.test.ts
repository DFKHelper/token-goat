/** An MCP recall id handed to the model keeps naming the text it was offered for. The id used to cover only session, tool and input, so a second answer to the same call overwrote the first and the first id printed the wrong page. Driven through the real hook registry (runHook) for the offered notice, and through storeMcpOutput/getMcpOutput for the read-only repeat check, which must still find the newest answer. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Pure spy, as in hooks_mcp_stats.test.ts: the real recordStat writes to a machine-wide database a unit test must not touch.
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, recordStat: vi.fn() }
})

import { getBashOutput } from '../src/bash_output_cache.js'
import { cmdMcpHistory } from '../src/cache_session_commands.js'
import { buildEvent } from '../src/relay.js'
import { runHook } from '../src/hook_registry.js'
import { getMcpOutput, storeMcpOutput } from '../src/mcp_cache.js'

// HAND-DERIVED: a mutating tool name (create verb) so the post hook stores for recall on every call with no dedup, and two row sets that differ only in the marker the test reads back.
const MUTATING_TOOL = 'mcp__srv__update_rows'
const READ_TOOL = 'mcp__plugin_github_github__search_issues'

function rows(tag: string): string {
  return JSON.stringify(
    Array.from({ length: 200 }, (_, i) => ({ id: i, title: `issue ${tag} number ${i}`, state: 'open', url: `https://github.com/o/r/issues/${i}` })),
  )
}

let tmpHome: string
let prevHome: string | undefined
let prevCompressFlag: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  prevCompressFlag = process.env['TOKEN_GOAT_MCP_COMPRESS']
  delete process.env['TOKEN_GOAT_MCP_COMPRESS']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-offered-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  if (prevCompressFlag === undefined) delete process.env['TOKEN_GOAT_MCP_COMPRESS']
  else process.env['TOKEN_GOAT_MCP_COMPRESS'] = prevCompressFlag
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

async function offeredId(sessionId: string, text: string): Promise<string> {
  const result = await runHook(
    buildEvent('post_tool_use', { tool_name: MUTATING_TOOL, tool_input: { query: 'same call' }, session_id: sessionId, tool_response: text }),
  )
  expect(result.hookType).toBe('rewriteOutput')
  if (result.hookType !== 'rewriteOutput') throw new Error('no rewrite')
  const m = /full via mcp-output (mcp_[0-9a-f]+)\]/.exec(result.updatedOutput)
  if (!m?.[1]) throw new Error(`no offered id in: ${result.updatedOutput.slice(0, 200)}`)
  return m[1]
}

describe('an offered MCP result id keeps its own text', () => {
  it('same tool call, two answers: two ids, each returning its own text', async () => {
    const first = await offeredId('mcp-offered-1', rows('alpha'))
    const second = await offeredId('mcp-offered-1', rows('beta'))
    expect(second).not.toBe(first)
    expect(getBashOutput(first)?.output).toContain('issue alpha number 7')
    expect(getBashOutput(second)?.output).toContain('issue beta number 7')
  })

  it('the same answer twice keeps one id', async () => {
    const first = await offeredId('mcp-offered-2', rows('gamma'))
    const again = await offeredId('mcp-offered-2', rows('gamma'))
    expect(again).toBe(first)
  })

  it('the read-only repeat check finds the newest answer, and the older id still holds the older text', () => {
    const input = { query: 'is:open' }
    const a = storeMcpOutput('mcp-offered-3', READ_TOOL, input, 'answer one', true)
    const b = storeMcpOutput('mcp-offered-3', READ_TOOL, input, 'answer two', true)
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(b).not.toBe(a)
    expect(getMcpOutput('mcp-offered-3', READ_TOOL, input)).toBe(b)
    expect(getBashOutput(a as string)?.output).toBe('answer one')
    expect(getBashOutput(b as string)?.output).toBe('answer two')
  })

  it('mcp-history lists each stored answer once and never the call-key pointer as a blank row', () => {
    const input = { query: 'is:history' }
    const a = storeMcpOutput('mcp-offered-5', READ_TOOL, input, 'history one', true)
    const b = storeMcpOutput('mcp-offered-5', READ_TOOL, input, 'history two', true)
    const writes: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    })
    try {
      cmdMcpHistory({ json: true })
    } finally {
      spy.mockRestore()
    }
    const rows = JSON.parse(writes.join('')) as Array<{ id: string; toolName?: string }>
    expect(rows.map((r) => r.id).sort()).toEqual([a as string, b as string].sort())
    expect(rows.every((r) => (r.toolName ?? '') !== '')).toBe(true)
  })

  it('an identical answer stored twice keeps one id and one file', () => {
    const input = { query: 'is:closed' }
    const a = storeMcpOutput('mcp-offered-4', READ_TOOL, input, 'same text', true)
    const b = storeMcpOutput('mcp-offered-4', READ_TOOL, input, 'same text', true)
    expect(b).toBe(a)
    const dir = path.join(tmpHome, 'bash_outputs')
    const bodies = fs.readdirSync(dir).filter((f) => f.startsWith('mcp_') || f.startsWith('ptr_mcp_'))
    // One body file plus the redirect at the call's own key, which carries the bash pointer prefix.
    expect(bodies.length).toBe(2)
  })
})
