import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

import { runContextStats } from '../src/cli_context_stats.js'
import {
  SESSION_READ_CAP_BYTES,
  NOT_ITEMISED_LABEL,
  NOT_ITEMISED_AFTER_COMPACTION_LABEL,
  type SessionStart,
} from '../src/session_start_size.js'

// Provenance: every fixture is synthetic. Record and attachment shapes are FORMAT-DERIVED from Claude Code transcripts on this machine (key names only, read by key shape, no text copied): attachment.type skill_listing (content), agent_listing_delta (addedLines, addedTypes), deferred_tools_delta (addedNames); type "system" with subtype "compact_boundary"; message.usage with input_tokens, cache_creation_input_tokens, cache_read_input_tokens, and a message.id repeated per streamed block. The Copilot event shape is FORMAT-DERIVED from src/copilot_waste.ts (session.shutdown data fields); its token figures 6569, 7268 and 111 are the real-session figures quoted in that file's header comment.

function usageRecord(id: string, input: number, cacheWrite: number, cacheRead: number): Record<string, unknown> {
  return {
    type: 'assistant',
    message: {
      id,
      usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: 5 },
    },
  }
}

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n'
}

function posixOf(p: string): string {
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1')
}

async function capture(opts: Parameters<typeof runContextStats>[0]): Promise<string> {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  })
  try {
    await runContextStats(opts)
  } finally {
    spy.mockRestore()
  }
  return chunks.join('')
}

describe('context-stats session start', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ctx-session-'))
    // Keep the host's real transcript directories out of the run, and pin the harness so the reader is chosen by the transcript.
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tempDir, 'cfg'))
    vi.stubEnv('COPILOT_HOME', path.join(tempDir, 'cop'))
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  function writeTranscript(name: string, text: string): string {
    const dir = path.join(tempDir, 'transcripts')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    fs.writeFileSync(file, text)
    return file
  }

  it('reports the listings and the host-measured first and last request, with the not-itemised difference', async () => {
    const file = writeTranscript(
      'listings.jsonl',
      jsonl([
        { type: 'attachment', attachment: { type: 'skill_listing', isInitial: true, content: '- alpha: first skill\n- beta: second skill' } },
        { type: 'attachment', attachment: { type: 'agent_listing_delta', isInitial: true, addedLines: ['- explorer: finds code'], addedTypes: ['explorer'] } },
        { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: ['WebSearch', 'TodoWrite'] } },
        usageRecord('m1', 100, 200, 1200),
        usageRecord('m1', 100, 200, 1200),
        usageRecord('m2', 50, 0, 1400),
      ]),
    )
    const out = JSON.parse(await capture({ project: tempDir, json: true, session: file })) as {
      session_start: SessionStart
      claude_md_total: number
      memory_md_tokens: number
    }
    const start = out.session_start
    expect(start.host).toBe('claude-code')
    expect(start.note).toBeNull()
    expect(start.tail_only).toBe(false)
    expect(start.skills?.count).toBe(2)
    expect(start.agents?.count).toBe(1)
    expect(start.deferred_tools?.count).toBe(2)
    expect(start.first_request_tokens).toBe(1500)
    expect(start.now_tokens).toBe(1450)
    expect(start.requests_in_window).toBe(2)
    expect(start.tool_definitions_tokens).toBeNull()
    const named = out.claude_md_total + out.memory_md_tokens + start.skills!.tokens + start.agents!.tokens + start.deferred_tools!.tokens
    expect(start.not_itemised_tokens).toBe(1500 - named)

    const human = await capture({ project: tempDir, session: file })
    expect(human).toContain('## Session start')
    expect(human).toContain('Measured by the host')
    expect(human).toContain(`${NOT_ITEMISED_LABEL}: ${1500 - named} tok`)
  })

  it('after a compaction, measures the window from its first request', async () => {
    const file = writeTranscript(
      'compacted.jsonl',
      jsonl([
        usageRecord('a', 100, 0, 1000),
        { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 1100, postTokens: 410 } },
        usageRecord('b', 10, 0, 400),
        usageRecord('c', 20, 0, 430),
      ]),
    )
    const start = JSON.parse(await capture({ project: tempDir, json: true, session: file }))['session_start']
    expect(start.first_request_tokens).toBe(410)
    expect(start.now_tokens).toBe(450)
    expect(start.requests_in_window).toBe(2)
  })

  it('after a compaction, the not-itemised line also names the summary and the first message', async () => {
    const file = writeTranscript(
      'compacted-label.jsonl',
      jsonl([
        usageRecord('a', 100, 0, 1000),
        { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 1100, postTokens: 410 } },
        usageRecord('b', 10, 0, 400),
      ]),
    )
    const start = JSON.parse(await capture({ project: tempDir, json: true, session: file }))['session_start']
    expect(start.after_compaction).toBe(true)
    const human = await capture({ project: tempDir, session: file })
    expect(human).toContain(`${NOT_ITEMISED_AFTER_COMPACTION_LABEL}: ${start.not_itemised_tokens} tok`)
    expect(human).not.toContain(`${NOT_ITEMISED_LABEL}:`)
  })

  it('when the named parts exceed the first request, says the estimates exceed the measured size', async () => {
    const file = writeTranscript(
      'oversized-listing.jsonl',
      jsonl([
        { type: 'attachment', attachment: { type: 'skill_listing', isInitial: true, content: Array.from({ length: 200 }, (_, i) => `- skill-${i}: ${'y'.repeat(30)}`).join('\n') } },
        usageRecord('m1', 100, 0, 300),
      ]),
    )
    const start = JSON.parse(await capture({ project: tempDir, json: true, session: file }))['session_start']
    expect(start.after_compaction).toBe(false)
    expect(start.not_itemised_tokens).toBeLessThan(0)
    const human = await capture({ project: tempDir, session: file })
    expect(human).toContain(`${NOT_ITEMISED_LABEL}: estimates exceed the measured size by ${-start.not_itemised_tokens} tok`)
    expect(human).not.toMatch(/not itemised[^\n]*: -\d/)
  })

  it('with no usage record, says so and leaves the measured numbers null', async () => {
    const file = writeTranscript(
      'no-usage.jsonl',
      jsonl([{ type: 'attachment', attachment: { type: 'skill_listing', isInitial: true, content: '- alpha: first skill' } }]),
    )
    const out = JSON.parse(await capture({ project: tempDir, json: true, session: file }))
    expect(out.session_start.note).toBe('no usage record in the transcript')
    expect(out.session_start.first_request_tokens).toBeNull()
    expect(out.session_start.now_tokens).toBeNull()
    expect(out.session_start.not_itemised_tokens).toBeNull()
    expect(out.session_start.skills.count).toBe(1)
    const human = await capture({ project: tempDir, session: file })
    expect(human).toContain(`${NOT_ITEMISED_LABEL}: not measured (no usage record in the transcript)`)
  })

  it('measures a sub-agent transcript the same way as a session transcript', async () => {
    const dir = path.join(tempDir, 'projects', 'proj', 'session-1', 'subagents')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'agent-x.jsonl')
    fs.writeFileSync(file, jsonl([usageRecord('s1', 5, 5, 990)]))
    const start = JSON.parse(await capture({ project: tempDir, json: true, session: file }))['session_start']
    expect(start.host).toBe('claude-code')
    expect(start.first_request_tokens).toBe(1000)
  })

  it('refuses a transcript a read rule denies, and says so in one line', async () => {
    const file = writeTranscript('denied.jsonl', jsonl([usageRecord('d1', 1, 1, 1)]))
    fs.mkdirSync(path.join(tempDir, '.claude'), { recursive: true })
    const rule = `Read(/${posixOf(path.join(tempDir, 'transcripts'))}/*)`
    fs.writeFileSync(path.join(tempDir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [rule] } }))
    const out = JSON.parse(await capture({ project: tempDir, json: true, session: file }))
    expect(out.session_start.host).toBe('claude-code')
    expect(out.session_start.note).toBe('transcript denied by a read rule')
    expect(out.session_start.first_request_tokens).toBeNull()
    expect(out.session_start.transcript_bytes).toBeNull()
  })

  it('reads only the last 32 MB of an oversized transcript, and leaves a window start before the tail unknown', async () => {
    const dir = path.join(tempDir, 'transcripts')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'huge.jsonl')
    const head = jsonl([usageRecord('head', 9000, 999, 0)])
    const filler = ('y'.repeat(1024 * 1024) + '\n').repeat(33)
    const tail = jsonl([usageRecord('tail', 300, 0, 700)])
    fs.writeFileSync(file, head + filler + tail)
    const out = JSON.parse(await capture({ project: tempDir, json: true, session: file }))
    expect(out.session_start.transcript_bytes).toBeGreaterThan(SESSION_READ_CAP_BYTES)
    expect(out.session_start.tail_only).toBe(true)
    expect(out.session_start.first_request_tokens).toBeNull()
    expect(out.session_start.note).toBe('window start is before the last 32 MB')
    expect(out.session_start.now_tokens).toBe(1000)
  })

  it('measures the window from a compaction inside the last 32 MB of an oversized transcript', async () => {
    const dir = path.join(tempDir, 'transcripts')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'huge-compacted.jsonl')
    const head = jsonl([usageRecord('head', 9000, 999, 0)])
    const filler = ('y'.repeat(1024 * 1024) + '\n').repeat(33)
    const tail = jsonl([
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 1100, postTokens: 410 } },
      usageRecord('t1', 400, 0, 0),
      usageRecord('t2', 10, 0, 90),
    ])
    fs.writeFileSync(file, head + filler + tail)
    const start = JSON.parse(await capture({ project: tempDir, json: true, session: file }))['session_start']
    expect(start.tail_only).toBe(true)
    expect(start.note).toBeNull()
    expect(start.first_request_tokens).toBe(400)
    expect(start.now_tokens).toBe(100)
    expect(start.requests_in_window).toBe(2)
  })

  it('reads a Copilot CLI event log from its shutdown token split', async () => {
    const dir = path.join(tempDir, 'cop', 'session-state', 'abc')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'events.jsonl')
    fs.writeFileSync(
      file,
      jsonl([
        { type: 'session.start', data: {} },
        { type: 'session.shutdown', data: { systemTokens: 6569, toolDefinitionsTokens: 7268, conversationTokens: 111, currentTokens: 13948 } },
      ]),
    )
    const out = JSON.parse(await capture({ project: tempDir, json: true, session: file }))
    expect(out.session_start.host).toBe('copilot-cli')
    expect(out.session_start.now_tokens).toBe(13948)
    expect(out.session_start.tool_definitions_tokens).toBe(7268)
    expect(out.session_start.first_request_tokens).toBeNull()
    expect(out.session_start.not_itemised_tokens).toBeNull()
  })

  it('with no session, prints today\'s output plus one line and exits cleanly', async () => {
    fs.mkdirSync(path.join(tempDir, 'cfg'), { recursive: true })
    fs.mkdirSync(path.join(tempDir, 'cop'), { recursive: true })
    const out = JSON.parse(await capture({ project: tempDir, json: true }))
    expect(out.session_start.host).toBeNull()
    expect(out.session_start.note).toBe('no session transcript found')
    expect(out.session_start.first_request_tokens).toBeNull()
    expect(out.session_start.tool_definitions_tokens).toBeNull()
    const human = await capture({ project: tempDir })
    expect(human).toContain(`${NOT_ITEMISED_LABEL}: not measured (no session transcript found)`)
    expect(human).toContain('## Total estimated context overhead')
  })
})
