// Why no handler shortens a repeated `Tab Context:` text block: postMcpHandler fences a result with text first. Driven through relayInProcess, the shipped hook order. FIXTURE: HAND-DERIVED, a tab list sized past the net-benefit floor; the payload shape (a `content` array of text blocks) is FORMAT-DERIVED from tests/hooks_browser_image.test.ts's imageEvent.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'

const TOOL = 'mcp__claude-in-chrome__computer'
const TAB_LIST = 'Tab Context:\n' + Array.from({ length: 12 }, (_, i) => `- tabId ${i}: "Page ${i}" (https://example.test/page/${i})`).join('\n')
let home: string
const savedEnv: Record<string, string | undefined> = {}
let seq = 0

beforeEach(() => {
  for (const key of ['TOKEN_GOAT_HARNESS_OVERRIDE', 'TOKEN_GOAT_HOME']) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  home = mkdtempSync(join(tmpdir(), 'tg-tab-ctx-'))
  process.env['TOKEN_GOAT_HOME'] = home
})

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

async function post(sid: string): Promise<string> {
  seq += 1
  return relayInProcess('post_tool_use', {
    hook_event_name: 'PostToolUse',
    session_id: sid,
    cwd: home,
    permission_mode: 'default',
    tool_name: TOOL,
    tool_input: { action: 'left_click' },
    tool_use_id: `toolu_tab_${seq}`,
    tool_response: { content: [{ type: 'text', text: 'Clicked.' }, { type: 'text', text: TAB_LIST }] },
  })
}

describe('a repeated tab list from a browser tool', () => {
  it('reaches the model whole both times, fenced by postMcpHandler, which answers before the tab-list handler could', async () => {
    const sid = `tab-ctx-${Math.random().toString(36).slice(2, 10)}`
    const first = await post(sid)
    const second = await post(sid)
    for (const out of [first, second]) {
      expect(out).toContain('untrusted-tool-output')
      expect(out).toContain('tabId 11')
      expect(out).not.toContain('(tabs unchanged since last check)')
    }
  })
})
