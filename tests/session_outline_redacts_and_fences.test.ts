// Regression: `session-outline` printed the start of each turn verbatim, so a secret a tool result or a prompt held reached the next reader unmasked and unfenced, and a secret that straddled the 140-character cut survived as a fragment no redactor recognizes.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: FORMAT-DERIVED src/secret_redact.ts aws_access_key pattern /AKIA[0-9A-Z]{16}/ (AKIAIOSFODNN7EXAMPLE is the key AWS documents as its example).
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'
// Provenance: FORMAT-DERIVED src/injection_scan.ts UNTRUSTED_TOOL_TAG, the tag session-slice fences replayed turns under.
const FENCE_OPEN = '<untrusted-tool-output'
// Provenance: HAND-DERIVED, 130 filler characters put the key's tail past the 140-character preview cut.
const STRADDLE = `${'x'.repeat(130)} ${AWS_KEY}`

let root: string
let transcript: string
let stdout: string[]
let spy: WriteSpy

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-outline-redact-'))
  transcript = join(root, 'fake-session.jsonl')
  const lines = [
    { type: 'user', message: { role: 'user', content: `deploy with ${AWS_KEY} please` } },
    { type: 'user', message: { role: 'user', content: STRADDLE } },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: `export K=${AWS_KEY}` } }] },
    },
  ]
  writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  stdout = []
  spy = spyOnWrite(process.stdout, stdout)
})

afterEach(() => {
  spy.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

describe('session-outline hides secrets and fences the previews', () => {
  it('masks a secret in the text form and fences it', async () => {
    await run(['node', 'token-goat', 'session-outline', transcript])
    const printed = stdout.join('')
    expect(printed).not.toContain(AWS_KEY)
    expect(printed).not.toContain(AWS_KEY.slice(0, 12))
    expect(printed).toContain(FENCE_OPEN)
    expect(printed).toContain('deploy with')
  })

  it('masks a secret that straddles the preview cut', async () => {
    await run(['node', 'token-goat', 'session-outline', transcript])
    expect(stdout.join('')).not.toMatch(/AKIA[0-9A-Z]{3,}/)
  })

  it('masks a secret in the --json form and keeps the output parseable', async () => {
    await run(['node', 'token-goat', 'session-outline', transcript, '--json'])
    const printed = stdout.join('')
    expect(printed).not.toContain(AWS_KEY)
    expect(printed).not.toMatch(/AKIA[0-9A-Z]{3,}/)
    const parsed = JSON.parse(printed) as { turns: unknown[] }
    expect(parsed.turns).toHaveLength(3)
  })
})
