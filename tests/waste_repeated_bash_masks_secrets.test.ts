import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { buildWasteReport, costPerCall, parseTranscript, repeatedUncompressedBashCommands } from '../src/waste.js'

// Provenance: FORMAT-DERIVED. The key is AWS's documentation example access key id (AKIAIOSFODNN7EXAMPLE), joined at run time so no scanner sees it whole in this file; the masking being tested is src/secret_redact.ts, reached through src/redact_or_withhold.ts, the same call summarizeInput makes.
const KEY = 'AKIA' + 'IOSFODNN7EXAMPLE'
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-mask-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function transcript(commands: string[]): string {
  const lines: string[] = []
  commands.forEach((command, i) => {
    const id = `t${i}`
    lines.push(JSON.stringify({ cwd: dir, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }))
    lines.push(JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'x'.repeat(100) }] }] } }))
  })
  const file = path.join(dir, 't.jsonl')
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return file
}

describe('a repeated command that holds a secret is masked in the report', () => {
  it('masks the token in the text of the repeated command, even where a cut would split it', async () => {
    // The key starts before column 40, where the audit view cuts, so a late mask would leave its first characters.
    const command = `AWS_ACCESS_KEY_ID=${KEY} aws s3 ls s3://bucket-with-a-long-name-here`
    const flagged = await repeatedUncompressedBashCommands(costPerCall(parseTranscript(transcript([command, command]))))
    expect(flagged).toHaveLength(1)
    expect(flagged[0]?.count, 'equal commands are still counted together').toBe(2)
    expect(flagged[0]?.normalized).not.toContain(KEY.slice(0, 8))
    expect(flagged[0]?.normalized.slice(0, 40)).not.toContain('AKIAIOSF')
  })

  it('keeps the token out of every part of the --json form of the whole report', async () => {
    const command = `curl -H "x-key: ${KEY}" https://example.com/api`
    const report = await buildWasteReport(transcript([command, command]))
    expect(report.repeatedUncompressedBash).toHaveLength(1)
    expect(JSON.stringify(report)).not.toContain(KEY.slice(0, 8))
  })

  it('leaves a command with no secret as written', async () => {
    const flagged = await repeatedUncompressedBashCommands(costPerCall(parseTranscript(transcript(['ls -la src', 'ls -la src']))))
    expect(flagged[0]?.normalized).toBe('ls -la src')
  })

  it('masks a token in a path the report names as read and never touched again', async () => {
    const file = path.join(dir, `${KEY}.txt`)
    const lines = [
      JSON.stringify({ message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: file } }] } }),
      JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: [{ type: 'text', text: 'x'.repeat(100) }] }] } }),
    ]
    const transcriptFile = path.join(dir, 'r.jsonl')
    fs.writeFileSync(transcriptFile, lines.join('\n') + '\n')
    const report = await buildWasteReport(transcriptFile)
    expect(JSON.stringify(report)).not.toContain(KEY.slice(0, 8))
  })
})
