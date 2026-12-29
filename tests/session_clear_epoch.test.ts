/** A session-start with source `clear` empties the model's context, so it moves the compaction epoch like pre_compact does; startup, resume and fork leave it alone. Fixtures: FORMAT-DERIVED from https://code.claude.com/docs/en/hooks (SessionStart source: startup, resume, clear, compact) and schemas/copilot_cli.hooks.json (sessionStart source: startup, resume, new). */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Resume from '../src/resume.js'

const packet = vi.hoisted(() => ({ calls: 0 }))
vi.mock('../src/resume.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Resume>()
  return { ...actual, buildResumePacket: async () => { packet.calls += 1; return '# Resume packet - session probe\n' } }
})

import type { HookEvent } from '../src/hook_registry.js'
import { sessionStartHandler } from '../src/hooks_session_start.js'
import { exportSessionState, getCompactedAt, importSessionState } from '../src/session.js'
import { readCompactedAtEpoch } from '../src/session_store.js'

const EMPTY_STATE = JSON.parse(JSON.stringify(exportSessionState()))

let tmpHome: string
let prevHome: string | undefined

function startEvent(source: string, sessionId: string | undefined = 'clear-probe'): HookEvent {
  return { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId, agentId: undefined, raw: { source, cwd: tmpHome } }
}

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-clear-epoch-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  packet.calls = 0
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
})

afterEach(() => {
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

describe('session start moves the compaction epoch only when the context was emptied', () => {
  it.each([
    ['Claude Code clear', 'clear'],
    ['Copilot CLI new', 'new'],
  ])('%s stamps the epoch in memory and on disk, and builds no recovery packet', async (_host, source) => {
    expect(getCompactedAt()).toBe(0)
    await sessionStartHandler(startEvent(source))
    expect(getCompactedAt()).toBeGreaterThan(0)
    expect(readCompactedAtEpoch('clear-probe')).toBe(getCompactedAt())
    expect(packet.calls).toBe(0)
  })

  it.each(['startup', 'resume', 'fork'])('%s leaves the epoch alone', async (source) => {
    await sessionStartHandler(startEvent(source))
    expect(getCompactedAt()).toBe(0)
    expect(readCompactedAtEpoch('clear-probe')).toBe(0)
  })

  it('a clear stamps the subagent-salted key when the event names an agent', async () => {
    const event = { ...startEvent('clear'), agentId: 'agent-x' }
    await sessionStartHandler(event)
    expect(readCompactedAtEpoch('clear-probe:agent:agent-x')).toBeGreaterThan(0)
    expect(readCompactedAtEpoch('clear-probe')).toBe(0)
  })
})
