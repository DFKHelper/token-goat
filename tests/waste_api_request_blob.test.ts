/** Claude Code also writes `api-request-blob` transcript lines that repeat an assistant message, and `waste` counted every such copy as a second call. Provenance: FORMAT-DERIVED. The blob line keys and nesting (`type`, `sessionId`, `hash`, `message.role`, `message.content`) were read from the key structure of a real Claude Code 2.1.x transcript line on this machine; every value here is made up and no real transcript text is in this file. The assistant and result lines follow the shape tests/waste_unparseable_lines.test.ts builds. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runWasteCommand } from '../src/cli_waste.js'
import { auditSessionCorpus } from '../src/session_audit.js'
import { buildWasteReport, costPerCall, parseTranscript } from '../src/waste.js'

let tempDir: string

function assistantRead(id: string, file: string): Record<string, unknown> {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } }
}

function resultLine(id: string, text: string): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } }
}

function blobOf(line: Record<string, unknown>, type = 'api-request-blob'): Record<string, unknown> {
  return { type, sessionId: 'sess-made-up', hash: 'hash-made-up', message: line['message'] }
}

function write(name: string, lines: Record<string, unknown>[]): string {
  const file = path.join(tempDir, name)
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-blob-'))
})
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('api-request-blob lines', () => {
  const call = assistantRead('tu1', '/x/once.ts')
  const result = resultLine('tu1', 'z'.repeat(4000))

  it('are not read as a second call', () => {
    const parsed = parseTranscript(write('t.jsonl', [call, blobOf(call), result]))
    expect(parsed.calls.map((c) => c.id)).toEqual(['tu1'])
  })

  it('leave the total, the top calls and the never-touched list as one copy would', async () => {
    const single = await buildWasteReport(write('a.jsonl', [call, result]))
    const doubled = await buildWasteReport(write('b.jsonl', [call, blobOf(call), result]))
    expect(doubled.totalTokens).toBe(single.totalTokens)
    expect(doubled.topCalls).toEqual(single.topCalls)
    expect(doubled.neverTouchedAgain.map((f) => f.filePath)).toEqual(['/x/once.ts'])
  })

  it('a repeated Bash command that ran once is not reported as run twice', async () => {
    const bash = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tb1', name: 'Bash', input: { command: 'node made-up-script.js' } }] } }
    const report = await buildWasteReport(write('c.jsonl', [bash, blobOf(bash), resultLine('tb1', 'q'.repeat(4000))]))
    expect(report.repeatedUncompressedBash).toEqual([])
  })

  it('a copied tool id on a line type this build never heard of is still one call', () => {
    const parsed = parseTranscript(write('d.jsonl', [call, blobOf(call, 'future-line-type'), result]))
    expect(parsed.calls).toHaveLength(1)
  })

  it('a blob line holding an assistant text turn adds no turn', () => {
    const talk = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'made up words here' }] } }
    const parsed = parseTranscript(write('e.jsonl', [talk, blobOf(talk)]))
    expect(parsed.assistantTurns).toHaveLength(1)
  })
})

describe('session audit and the other transcript readers', () => {
  it('audit counts a call, an assistant text and the billed usage once with a blob copy beside them', async () => {
    const usage = { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 11, output_tokens: 3 }
    const turn = { type: 'assistant', message: { id: 'msg-made-up', role: 'assistant', usage, content: [{ type: 'text', text: 'made up words here' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/x/once.ts' } }] } }
    const lines = [turn, resultLine('tu1', 'z'.repeat(400))]
    const audit = async (name: string, withBlob: boolean) => {
      const dir = path.join(tempDir, name)
      fs.mkdirSync(path.join(dir, 'proj'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'proj', 's.jsonl'), (withBlob ? [turn, blobOf(turn), lines[1]!] : lines).map((l) => JSON.stringify(l)).join('\n') + '\n')
      return auditSessionCorpus({ dir })
    }
    const single = await audit('single', false)
    const doubled = await audit('doubled', true)
    expect(doubled.tools).toEqual(single.tools)
    expect(doubled.measured).toEqual(single.measured)
    expect(doubled.estimated.assistantText).toEqual(single.estimated.assistantText)
    expect(doubled.readInterception).toEqual(single.readInterception)
  })
})

describe('what a call costs', () => {
  it('includes what the model wrote as the call input, so a large Write shows', () => {
    const body = 'made up line of code\n'.repeat(2000)
    const write1 = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tw1', name: 'Write', input: { file_path: '/x/new.ts', content: body } }] } }
    const costs = costPerCall(parseTranscript(write('f.jsonl', [write1, resultLine('tw1', 'File created')])))
    expect(costs[0]!.tokens).toBeGreaterThan(Math.floor(body.length / 8))
  })

  it('the printed report says that results and call inputs are both counted', async () => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await runWasteCommand({ transcript: write('g.jsonl', [assistantRead('tu9', '/x/a.ts'), resultLine('tu9', 'ok')]), json: false })
      const text = spy.mock.calls.map((c) => String(c[0])).join('')
      expect(text).toMatch(/Total tokens: \d+\n/)
      expect(text).toMatch(/results the tools returned plus the input the model wrote/)
    } finally {
      spy.mockRestore()
    }
  })
})
