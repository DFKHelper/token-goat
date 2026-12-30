// A subagent is judged by its own context fill, not its parent's. Provenance: HAND-DERIVED sizes against the 512 KB default (hot x0.33 = ~169 KB); the Claude Code payload keys (session_id, agent_id, tool_name, tool_input) are FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts, and the Copilot CLI row uses the camelCase keys src/relay.ts::buildEvent accepts (sessionId, agentId, toolName) after the bridge canonicalizes the payload (src/bridges/copilot_cli.ts).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preCompactHandler } from '../src/hooks_compact.js'
import { preReadHandler } from '../src/hooks_read.js'
import { buildEvent } from '../src/relay.js'
import { getSessionId, importSessionState } from '../src/session.js'
import { saveSessionState, sessionFileStem, SESSIONS_SUBDIR } from '../src/session_store.js'
import { tokenGoatHome } from '../src/disk_cache.js'

const AGENT = 'agent-w484'
const tmpFiles: string[] = []
const keys: string[] = []
let savedHarness: string | undefined

function seed(key: string, bashCount: number): void {
  // pressureRawTotal = CATALOG_TOKENS + bashCount * 500 when no transcript is measured: 1000 entries is the hot band under the generic harness.
  const bashOutputs: Array<[string, string]> = Array.from({ length: bashCount }, (_, i) => [`cmd${i}`, `output${i}`])
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs, curlDownloads: [] })
  saveSessionState(key)
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  keys.push(key)
}

function bigFile(kb: number): string {
  const p = path.join(os.tmpdir(), `tg-subpress-${process.pid}-${Math.random().toString(36).slice(2)}.bin`)
  fs.writeFileSync(p, 'x'.repeat(kb * 1024))
  tmpFiles.push(p)
  return p
}

function claudeRead(file: string, agentId?: string) {
  return buildEvent('pre_tool_use', { session_id: getSessionId(), tool_name: 'Read', tool_input: { file_path: file }, ...(agentId ? { agent_id: agentId } : {}) })
}

function copilotRead(file: string, agentId?: string) {
  return buildEvent('pre_tool_use', { sessionId: getSessionId(), toolName: 'view', toolArgs: { path: file }, tool_input: { file_path: file }, ...(agentId ? { agentId } : {}) })
}

beforeEach(() => {
  savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'generic'
})

afterEach(() => {
  if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
  for (const f of tmpFiles.splice(0)) fs.rmSync(f, { force: true })
  for (const k of keys.splice(0)) fs.rmSync(path.join(tokenGoatHome(), SESSIONS_SUBDIR, sessionFileStem(k) + '.json'), { force: true })
})

describe.each([
  ['Claude Code', claudeRead],
  ['Copilot CLI', copilotRead],
])('%s payload: the size limit follows the agent that reads', (_host, makeRead) => {
  it('a hot parent does not tighten the limit of an empty subagent', () => {
    seed(getSessionId(), 1000)
    const out = preReadHandler(makeRead(bigFile(400), AGENT))
    expect(out.hookType).not.toBe('deny')
  })

  it('a hot subagent under a cool parent gets the tighter limit', () => {
    seed(`${getSessionId()}:agent:${AGENT}`, 1000)
    const out = preReadHandler(makeRead(bigFile(400), AGENT))
    expect(out.hookType).toBe('deny')
  })

  it('the main session keeps its limit: hot denies the same file, cool does not', () => {
    const file = bigFile(400)
    expect(preReadHandler(makeRead(file)).hookType).not.toBe('deny')
    seed(getSessionId(), 1000)
    expect(preReadHandler(makeRead(file)).hookType).toBe('deny')
  })

  it('a hot subagent sees the advisory suffix and a hot parent does not put it on an empty subagent', () => {
    const file = bigFile(150)
    seed(getSessionId(), 1000)
    const quiet = preReadHandler(makeRead(file, AGENT))
    expect(quiet.hookType).toBe('context')
    expect(quiet.hookType === 'context' ? quiet.context : '').not.toContain('Context pressure: hot')
    seed(`${getSessionId()}:agent:${AGENT}`, 1000)
    const loud = preReadHandler(makeRead(file, AGENT))
    expect(loud.hookType === 'context' ? loud.context : '').toContain('Context pressure: hot')
  })
})

describe('preCompactHandler tier', () => {
  function directive(agentId?: string): string {
    const event = buildEvent('pre_compact', { session_id: getSessionId(), ...(agentId ? { agent_id: agentId } : {}), trigger: 'manual' })
    const out = preCompactHandler(event)
    return out.hookType === 'context' ? out.context : ''
  }

  it('a hot parent does not set the tier of a subagent event; the main session still gets hot', () => {
    seed(getSessionId(), 1000)
    expect(directive(AGENT)).toContain('(cool context pressure)')
    expect(directive()).toContain('(hot context pressure)')
  })
})
