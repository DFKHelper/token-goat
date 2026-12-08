// Fixture: envelope from the CAPTURE lines in tests/session_audit_tool_errors.test.ts; commands HAND-DERIVED.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { auditSessionCorpus } from '../src/session_audit.js'
import { formatSessionAudit } from '../src/session_audit_report.js'

function bashCall(n: number, input: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'assistant',
    message: { id: `msg_shell_${n}`, model: 'claude-haiku-4-5-20251001', content: [{ type: 'tool_use', id: `toolu_shell_${n}`, name: 'Bash', input }] },
  })
}

describe('session audit: top-level commands per shell call', () => {
  let dir = ''

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shell-cmds-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function writeTranscript(...lines: string[]): void {
    const projectDir = path.join(dir, 'proj')
    fs.mkdirSync(projectDir, { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'session.jsonl'), lines.join('\n') + '\n')
  }

  it('counts `npm ci && npm test | tail -5` as 3 commands in 1 call', async () => {
    writeTranscript(bashCall(1, { command: 'npm ci && npm test | tail -5' }))
    const s = await auditSessionCorpus({ dir })
    expect(s.shellCommands).toEqual({ calls: 1, commands: 3, meanCommandsPerCall: 3 })
  })

  it('counts a single command as 1', async () => {
    writeTranscript(bashCall(1, { command: 'git status' }))
    const s = await auditSessionCorpus({ dir })
    expect(s.shellCommands).toEqual({ calls: 1, commands: 1, meanCommandsPerCall: 1 })
  })

  it('leaves a Bash call with no command string out of the count, beside a counted sibling', async () => {
    writeTranscript(bashCall(1, { description: 'no command field' }), bashCall(2, { command: 'git status' }))
    const s = await auditSessionCorpus({ dir })
    expect(s.shellCommands).toEqual({ calls: 1, commands: 1, meanCommandsPerCall: 1 })
  })

  it('renders the mean with its call count and says the census is Claude Code only', async () => {
    writeTranscript(bashCall(1, { command: 'npm ci && npm test | tail -5' }))
    const text = formatSessionAudit(await auditSessionCorpus({ dir }))
    expect(text).toContain('Shell calls: 1; mean commands per shell call: 3.00')
    expect(text).toContain('Claude Code Bash tool_use only')
  })
})
