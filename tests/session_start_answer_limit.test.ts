// A session-start answer stays within Claude Code's 10,000-character additionalContext cap (https://code.claude.com/docs/en/hooks), and the resume packet, which comes last, gets only the room left but always keeps its first lines. PROVENANCE: HAND-DERIVED. The notes block and the packet are STUBBED with text of known length: what they hold is not under test, only how the answer fits them; sessionStartOutput itself, the reminder and the serializer run for real.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProjectMemory from '../src/project_memory.js'
import type * as Resume from '../src/resume.js'

const stub = vi.hoisted(() => ({ notes: null as string | null, packet: null as string | null }))

vi.mock('../src/project_memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectMemory>()
  return { ...actual, projectNotesFor: () => stub.notes }
})
vi.mock('../src/resume.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Resume>()
  return { ...actual, buildResumePacket: async () => stub.packet }
})

import { serializeOutput } from '../src/hook_registry.js'
import type { HookEvent } from '../src/hook_registry.js'
import { sessionStartOutput } from '../src/hooks_session_start.js'

const LIMIT = 10_000
const PACKET_HEAD = '# Resume packet - session probe\n\n## Edited files\n- src/a.ts\n'

let cwd: string

function compactEvent(): HookEvent {
  return { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId: 'probe-session', agentId: undefined, raw: { source: 'compact', cwd } }
}

async function answerText(): Promise<string> {
  const out = await sessionStartOutput(compactEvent())
  if (out.hookType !== 'context') throw new Error(`expected a context answer, got ${out.hookType}`)
  return out.context
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ss-limit-'))
  stub.notes = null
  stub.packet = null
})

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true })
})

describe('sessionStartOutput answer limit', () => {
  it('keeps notes and packet whole, joined as before, when they fit', async () => {
    stub.notes = '## Notes\n- short finding'
    stub.packet = `${PACKET_HEAD}- tail line`
    const text = await answerText()
    expect(text.length).toBeLessThanOrEqual(LIMIT)
    expect(text.endsWith(`## Notes\n- short finding\n\n${PACKET_HEAD}- tail line`)).toBe(true)
  })

  it('gives the packet the room left when the notes are long, with its first lines intact', async () => {
    stub.notes = `## Notes\n${'n'.repeat(7_000)}`
    stub.packet = `${PACKET_HEAD}${'p'.repeat(6_000)}`
    const text = await answerText()
    expect(text.length).toBeLessThanOrEqual(LIMIT)
    expect(text).toContain(PACKET_HEAD)
  })

  it('keeps the packet head even when the notes alone would fill the whole limit', async () => {
    stub.notes = `## Notes\n${'n'.repeat(12_000)}`
    stub.packet = `${PACKET_HEAD}${'p'.repeat(6_000)}`
    const text = await answerText()
    expect(text.length).toBeLessThanOrEqual(LIMIT)
    expect(text).toContain(PACKET_HEAD)
  })

  it('cuts a packet longer than the whole limit, keeping its start', async () => {
    stub.packet = `${PACKET_HEAD}${'p'.repeat(20_000)}`
    const text = await answerText()
    expect(text.length).toBeLessThanOrEqual(LIMIT)
    expect(text).toContain(PACKET_HEAD)
  })

  it('reaches Claude Code and Copilot CLI within the limit on the wire', async () => {
    stub.notes = `## Notes\n${'n'.repeat(9_000)}`
    stub.packet = `${PACKET_HEAD}${'p'.repeat(6_000)}`
    const out = await sessionStartOutput(compactEvent())
    for (const harness of ['claudecode', 'copilot_cli'] as const) {
      const wire = serializeOutput(out, 'session_start', harness, compactEvent())
      // The limit is on the context text itself, not on the JSON that wraps it.
      const body = wire.startsWith('{') ? (JSON.parse(wire).hookSpecificOutput?.additionalContext ?? JSON.parse(wire).systemMessage) : wire
      expect(String(body).length, harness).toBeLessThanOrEqual(LIMIT)
      expect(String(body), harness).toContain(PACKET_HEAD)
    }
  })
})
