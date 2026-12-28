import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { logHintEmission, resetHintStats, resolvePendingHintsForEvent, type CategoryEfficacy } from '../src/hint_stats.js'
import { getHintStatsSummary } from '../src/hint_stats_read.js'
import { clearModuleCaches } from '../src/reset.js'
import type { HookEvent } from '../src/hook_registry.js'

// HAND-DERIVED: synthetic hint_emissions rows written through the production logHintEmission and resolved through the production resolvePendingHintsForEvent; the PowerShell tool name is the one Claude Code's PowerShell tool sends (src/hooks_bash.ts registers its pre hook for toolName 'PowerShell').
function nonce(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function shellEvent(toolName: string, command: string, sessionId: string): HookEvent {
  return { eventName: 'post_tool_use', toolName, toolInput: { command }, sessionId, agentId: undefined, raw: {} }
}

function row(rows: readonly CategoryEfficacy[], category: string): CategoryEfficacy {
  const found = rows.find((r) => r.category === category)
  if (found === undefined) throw new Error(`no row for ${category}`)
  return found
}

beforeEach(() => {
  clearModuleCaches()
  resetHintStats()
})

afterEach(() => {
  resetHintStats()
  clearModuleCaches()
})

describe('hint follow-through seen on every shell tool', () => {
  for (const tool of ['Bash', 'PowerShell']) {
    it(`counts a json-query run on ${tool} after a hint that named the file as followed`, () => {
      const session = nonce('sht')
      logHintEmission('bash_redirect', session, 'src/a1.ts', false, 100)
      resolvePendingHintsForEvent(shellEvent(tool, 'token-goat json-query src/a1.ts a.b', session))
      const r = row(getHintStatsSummary(session), 'bash_redirect')
      expect(r.actedOn).toBe(1)
      expect(r.pending).toBe(0)
    })

    it(`still counts a plain ${tool} read of the named file after a re-read hint as not followed`, () => {
      const session = nonce('shd')
      logHintEmission('read_reread_dedup', session, 'src/b1.ts', false, 100)
      resolvePendingHintsForEvent(shellEvent(tool, 'ls', session))
      resolvePendingHintsForEvent(shellEvent(tool, 'cat src/b1.ts', session))
      const r = row(getHintStatsSummary(session), 'read_reread_dedup')
      expect(r.actedOn).toBe(0)
      expect(r.pending).toBe(0)
    })
  }
})
