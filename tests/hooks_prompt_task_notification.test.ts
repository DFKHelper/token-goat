import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HookEvent } from '../src/hook_registry.js'
import { parkAgentReceipt } from '../src/agent_receipt.js'
import { userPromptSubmitHandler } from '../src/hooks_session.js'
import { clearModuleCaches } from '../src/reset.js'
import type { HookOutput } from '../src/types.js'

// Provenance: FORMAT-DERIVED. The tags (task-notification, task-id, status, summary, output-file, tool-use-id) and the 9 and 17 character alphanumeric ids were counted in recorded Claude Code transcripts on this machine (tags and counts only, text unread).
function notification(id: string): string {
  return `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_01abc</tool-use-id>\n<output-file>/tmp/${id}.output</output-file>\n<status>completed</status>\n<summary>Agent "x" completed</summary>\n</task-notification>`
}

function promptEvent(prompt: string, sessionId: string): HookEvent {
  return { eventName: 'user_prompt_submit', toolName: undefined, toolInput: {}, sessionId, agentId: undefined, raw: { prompt } }
}

function text(out: HookOutput): string {
  return JSON.stringify(out)
}

function sid(): string {
  return `tn${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function setHarness(name: string | undefined): void {
  if (name === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = name
  clearModuleCaches()
}

describe('a background agent report arriving as a prompt', () => {
  beforeEach(() => clearModuleCaches())
  afterEach(() => setHarness(undefined))

  for (const host of ['claudecode', 'copilot_cli']) {
    it(`hands over the warning on ${host}`, async () => {
      setHarness(host)
      const s = sid()
      parkAgentReceipt(s, 'Everything is done.', `RECEIPT-ON-${host}`, 'a9b8c7d6e5f40312')
      const out = await userPromptSubmitHandler(promptEvent(notification('a9b8c7d6e5f40312'), s))
      expect(text(out)).toContain(`RECEIPT-ON-${host}`)
    })
  }

  it('hands over the warning parked for the agent id, once', async () => {
    const s = sid()
    parkAgentReceipt(s, 'Everything is done.', 'RECEIPT-FOR-A1 the report claims an edit it never made', 'a1b2c3d4e5f60718')
    const first = await userPromptSubmitHandler(promptEvent(notification('a1b2c3d4e5f60718'), s))
    expect(text(first)).toContain('RECEIPT-FOR-A1')
    const second = await userPromptSubmitHandler(promptEvent(notification('a1b2c3d4e5f60718'), s))
    expect(text(second)).not.toContain('RECEIPT-FOR-A1')
  })

  it('takes nothing for a typed prompt that only mentions the tag further on', async () => {
    const s = sid()
    parkAgentReceipt(s, 'Done.', 'RECEIPT-FOR-B', 'agent-bbbbbb')
    const out = await userPromptSubmitHandler(promptEvent(`please look at this: ${notification('agent-bbbbbb')}`, s))
    expect(text(out)).not.toContain('RECEIPT-FOR-B')
    const later = await userPromptSubmitHandler(promptEvent(notification('agent-bbbbbb'), s))
    expect(text(later)).toContain('RECEIPT-FOR-B')
  })

  it('ignores an id with odd characters or a huge length', async () => {
    const s = sid()
    parkAgentReceipt(s, 'Done.', 'RECEIPT-FOR-C', 'agent-cccccc')
    const odd = await userPromptSubmitHandler(promptEvent(notification('agent-cccccc"; drop'), s))
    const huge = await userPromptSubmitHandler(promptEvent(notification('a'.repeat(5000)), s))
    expect(text(odd)).not.toContain('RECEIPT-FOR-C')
    expect(text(huge)).not.toContain('RECEIPT-FOR-C')
    const ok = await userPromptSubmitHandler(promptEvent(notification('agent-cccccc'), s))
    expect(text(ok)).toContain('RECEIPT-FOR-C')
  })

  it('answers a plain prompt as before, leaving the parked warning in place', async () => {
    const s = sid()
    parkAgentReceipt(s, 'Done.', 'RECEIPT-FOR-D', 'agent-dddddd')
    const out = await userPromptSubmitHandler(promptEvent('continue with the plan please', s))
    expect(text(out)).not.toContain('RECEIPT-FOR-D')
    const later = await userPromptSubmitHandler(promptEvent(notification('agent-dddddd'), s))
    expect(text(later)).toContain('RECEIPT-FOR-D')
  })
})
