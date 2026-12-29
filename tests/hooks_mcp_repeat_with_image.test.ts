import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// Importing relay registers every hook module, so runHook dispatches through the production registry.
import { buildEvent } from '../src/relay.js'
import { runHook } from '../src/hook_registry.js'

// PROVENANCE: FORMAT-DERIVED from the MCP ContentBlock union (TextContent, ImageContent) at modelcontextprotocol.io/specification, in the block shape tests/fixtures/mcp_bare_array_payloads.ts establishes. The Copilot CLI payload is the normalised one hooks_bash_copilot_spooled_output.test.ts uses: tool_response is a string and _tg_harness names the host.
const IMAGE_BLOCK = { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg==', mimeType: 'image/png' }
const toolName = 'mcp__shots_server__read_page'

let tmpHome: string
let prevHome: string | undefined
let sessionId: string

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-mcp-image-repeat-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  sessionId = `mcp-img-${path.basename(tmpHome)}`
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

async function callTwice(input: Record<string, unknown>, response: unknown, extra: Record<string, unknown> = {}): Promise<string> {
  await runHook(buildEvent('post_tool_use', { tool_name: toolName, tool_input: input, session_id: sessionId, tool_response: response, ...extra }))
  const pre = await runHook(buildEvent('pre_tool_use', { tool_name: toolName, tool_input: input, session_id: sessionId, ...extra }))
  return pre.hookType
}

describe('a repeated read-only MCP call whose first result held a picture', () => {
  it('Claude Code: passes the repeat, because the stored copy lacks the image', async () => {
    const hook = await callTwice({ page: 'a' }, { content: [{ type: 'text', text: 'chart of the quarterly numbers' }, IMAGE_BLOCK] })
    expect(hook).toBe('pass')
  })

  it('Claude Code: passes the repeat of a bare block array holding an image', async () => {
    const hook = await callTwice({ page: 'b' }, [{ type: 'text', text: 'chart' }, IMAGE_BLOCK])
    expect(hook).toBe('pass')
  })

  it('Claude Code: still refuses the repeat of a text-only block result', async () => {
    const hook = await callTwice({ page: 'c' }, { content: [{ type: 'text', text: 'just prose' }] })
    expect(hook).toBe('deny')
  })

  it('Claude Code: still refuses the repeat of a plain string result', async () => {
    const hook = await callTwice({ page: 'd' }, 'plain words')
    expect(hook).toBe('deny')
  })

  // Copilot CLI hands the hook a text string only (textResultForLlm), never blocks, so no picture can be seen there and its text-only repeat is refused as before.
  it('Copilot CLI (sends no blocks, text only): still refuses the repeat', async () => {
    const hook = await callTwice({ page: 'e' }, 'plain words', { _tg_harness: 'copilot_cli' })
    expect(hook).toBe('deny')
  })

  it('Copilot CLI shape carrying blocks, should a build send them: passes the repeat', async () => {
    const hook = await callTwice({ page: 'f' }, { content: [{ type: 'text', text: 'chart' }, IMAGE_BLOCK] }, { _tg_harness: 'copilot_cli' })
    expect(hook).toBe('pass')
  })
})
