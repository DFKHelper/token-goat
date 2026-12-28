import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyHintTracking, resetHintStats } from '../src/hint_stats.js'
import { getHintStatsSummary } from '../src/hint_stats_read.js'
import { clearModuleCaches } from '../src/reset.js'
import { contextOutput } from '../src/hooks_common.js'
import { PRE_TOOL_CONTEXT_DROPPED } from '../src/harness_channels.js'
import type { HookEvent } from '../src/hook_registry.js'

// FORMAT-DERIVED: src/bridges/pi.ts (no context-injection channel in its tool_call handler), openclaw.ts (no context channel for the pre-tool answer) and opencode.ts (acts only on deny, updatedInput and image-shrink pre-tool answers); the event shape is the one tests/hint_stats.test.ts builds.
function nonce(): string {
  return `hd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function event(eventName: HookEvent['eventName'], sessionId: string): HookEvent {
  return { eventName, toolName: 'Bash', toolInput: { command: 'cat src/dropped.ts' }, sessionId, agentId: undefined, raw: {} }
}

const classify = (): { category: 'bash_redirect'; correlator: string | null } => ({ category: 'bash_redirect', correlator: 'src/dropped.ts' })

let saved: string | undefined

beforeEach(() => {
  saved = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  clearModuleCaches()
  resetHintStats()
})

afterEach(() => {
  if (saved === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved
  resetHintStats()
  clearModuleCaches()
})

function redirectRow() {
  const r = getHintStatsSummary().find((x) => x.category === 'bash_redirect')
  // A shown hint waits on its window, so it counts as pending and not yet as emitted.
  return { emitted: (r?.emitted ?? 0) + (r?.pending ?? 0), detected: r?.detected ?? 0 }
}

describe('a hint the host drops is not booked as shown', () => {
  it('names opencode, openclaw and pi', () => {
    expect([...PRE_TOOL_CONTEXT_DROPPED].sort()).toEqual(['openclaw', 'opencode', 'pi'])
  })

  for (const host of ['opencode', 'openclaw', 'pi']) {
    it(`books a pre-tool context hint on ${host} as detected, not emitted, and returns no context`, () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      const out = applyHintTracking(event('pre_tool_use', nonce()), contextOutput('Use token-goat read "src/dropped.ts"'), classify)
      expect(out.hookType).toBe('pass')
      expect(redirectRow()).toEqual({ emitted: 0, detected: 1 })
    })

    it(`still books a post-tool context hint on ${host}`, () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      const out = applyHintTracking(event('post_tool_use', nonce()), contextOutput('Use token-goat read "src/dropped.ts"'), classify)
      expect(out.hookType).toBe('context')
      expect(redirectRow().emitted).toBe(1)
    })
  }

  it('books a pre-tool context hint on claudecode as emitted', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    const out = applyHintTracking(event('pre_tool_use', nonce()), contextOutput('Use token-goat read "src/dropped.ts"'), classify)
    expect(out.hookType).toBe('context')
    expect(redirectRow()).toEqual({ emitted: 1, detected: 0 })
  })
})
