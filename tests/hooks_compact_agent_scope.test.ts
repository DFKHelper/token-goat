import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preCompactHandler } from '../src/hooks_compact.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getCompactedAt } from '../src/session.js'
import { loadSessionState } from '../src/session_store.js'

// Payload shapes come from relay.ts::buildEvent (FORMAT-DERIVED): Claude Code spells the ids session_id/agent_id, Copilot CLI sessionId/agentId; a host with no agent id sends neither.
const HOSTS: { name: string; payload: (sid: string, aid?: string) => Record<string, unknown> }[] = [
  { name: 'Claude Code', payload: (sid, aid) => ({ session_id: sid, hook_event_name: 'PreCompact', ...(aid ? { agent_id: aid } : {}) }) },
  { name: 'Copilot CLI', payload: (sid, aid) => ({ sessionId: sid, ...(aid ? { agentId: aid } : {}) }) },
]

/** The compaction epoch a fresh hook process sees for `key` after loading its state, with nothing saved in between. */
function epochSeenBy(key: string): number {
  clearModuleCaches()
  loadSessionState(key)
  return getCompactedAt()
}

describe('a compaction resets only the agent that compacted', () => {
  beforeEach(() => clearModuleCaches())
  afterEach(() => clearModuleCaches())

  for (const host of HOSTS) {
    it(`${host.name}: a subagent's compaction stamps that agent and leaves the main thread and its siblings alone`, () => {
      const sid = `scope-sub-${host.name.replace(/\W/g, '')}`
      clearModuleCaches()
      preCompactHandler(buildEvent('pre_compact', host.payload(sid, 'agent-a')))
      expect(epochSeenBy(`${sid}:agent:agent-a`)).toBeGreaterThan(0)
      expect(epochSeenBy(sid)).toBe(0)
      expect(epochSeenBy(`${sid}:agent:agent-b`)).toBe(0)
    })

    it(`${host.name}: a main-thread compaction still resets the main thread and every subagent`, () => {
      const sid = `scope-main-${host.name.replace(/\W/g, '')}`
      clearModuleCaches()
      preCompactHandler(buildEvent('pre_compact', host.payload(sid)))
      expect(epochSeenBy(sid)).toBeGreaterThan(0)
      expect(epochSeenBy(`${sid}:agent:agent-a`)).toBeGreaterThan(0)
      expect(epochSeenBy(`${sid}:agent:agent-b`)).toBeGreaterThan(0)
    })
  }

  it('an agent reads the later of its own stamp and the session stamp', () => {
    const sid = 'scope-both'
    clearModuleCaches()
    preCompactHandler(buildEvent('pre_compact', { session_id: sid, agent_id: 'agent-a' }))
    const own = epochSeenBy(`${sid}:agent:agent-a`)
    clearModuleCaches()
    preCompactHandler(buildEvent('pre_compact', { session_id: sid }))
    expect(epochSeenBy(`${sid}:agent:agent-a`)).toBeGreaterThanOrEqual(own)
    expect(epochSeenBy(sid)).toBeGreaterThan(0)
  })
})
