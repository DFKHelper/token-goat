// Regression: a forked Claude Code session copies the parent's transcript lines, so the same API response (one message id) sat in two files and session-audit billed it twice. One set of message ids per project folder counts a response once, and a file that fails partway puts its ids back.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { auditSessionCorpus, checkpointAudit, type SessionAuditSummary } from '../src/session_audit.js'
import { newToolErrorAccumulator } from '../src/tool_error_census.js'

// Provenance: FORMAT-DERIVED src/session_audit.ts auditOneFile reads message.id and message.usage.{input,cache_creation_input,cache_read_input,output}_tokens off an assistant line; the ids and counts here are made up.
function assistantLine(id: string, input: number): string {
  return JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }, content: [{ type: 'text', text: 'ok' }] } })
}

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-audit-fork-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(rel: string, lines: string[]): void {
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, lines.join('\n') + '\n')
}

describe('session-audit counts a forked session once', () => {
  it('counts a response copied into a second session of the same project once', async () => {
    write('proj-a/parent.jsonl', [assistantLine('msg_1', 10), assistantLine('msg_2', 20)])
    write('proj-a/fork.jsonl', [assistantLine('msg_1', 10), assistantLine('msg_2', 20), assistantLine('msg_3', 30)])
    const s = await auditSessionCorpus({ dir })
    expect(s.measured.apiCalls).toBe(3)
    expect(s.measured.inputTokens).toBe(60)
  })

  it('counts a response copied into a subagent lane of the same project once', async () => {
    write('proj-a/parent.jsonl', [assistantLine('msg_1', 10)])
    write('proj-a/sess-uuid/subagents/agent-1.jsonl', [assistantLine('msg_1', 10), assistantLine('msg_9', 5)])
    const s = await auditSessionCorpus({ dir })
    expect(s.measured.apiCalls).toBe(2)
  })

  it('still counts the same id once per project folder', async () => {
    write('proj-a/one.jsonl', [assistantLine('msg_1', 10)])
    write('proj-b/two.jsonl', [assistantLine('msg_1', 10)])
    const s = await auditSessionCorpus({ dir })
    expect(s.measured.apiCalls).toBe(2)
  })
})

describe('checkpointAudit and the message-id sets', () => {
  it('takes back ids a failed file added, keeping the ones seen before', async () => {
    write('proj-a/one.jsonl', [assistantLine('msg_1', 10)])
    const summary: SessionAuditSummary = await auditSessionCorpus({ dir })
    const seen = new Map<string, Set<string>>([['proj-a', new Set(['msg_1'])]])
    const restore = checkpointAudit(summary, [], [], newToolErrorAccumulator(), undefined, seen)
    seen.get('proj-a')!.add('msg_2')
    seen.set('proj-b', new Set(['msg_3']))
    restore()
    expect([...seen.keys()]).toEqual(['proj-a'])
    expect([...seen.get('proj-a')!]).toEqual(['msg_1'])
  })
})
