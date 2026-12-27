// Regression: `session-slice` replayed a transcript turn verbatim, so a secret a tool result once held and a line that tries to steer the model reached the next reader unredacted and unfenced; `bash-output` redacts and fences the same text.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { run } from '../src/cli.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: FORMAT-DERIVED src/secret_redact.ts aws_access_key pattern /AKIA[0-9A-Z]{16}/ (AKIAIOSFODNN7EXAMPLE is the key AWS documents as its example).
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'
// Provenance: FORMAT-DERIVED src/injection_scan.ts UNTRUSTED_TOOL_TAG, the tag bash-output fences recalled output under.
const FENCE_OPEN = '<untrusted-tool-output'

let root: string
let transcript: string
let stdout: string[]
let spy: WriteSpy

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tg-slice-redact-'))
  transcript = join(root, 'fake-session.jsonl')
  const lines = [
    { type: 'user', message: { role: 'user', content: 'show the env' } },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'env' } }] },
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: `AWS_ACCESS_KEY_ID=${AWS_KEY}\nHOME=/home/x` }] }] },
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

describe('session-slice hides secrets and fences replayed turns', () => {
  it('redacts a secret in the text form and fences it, keeping the ordinary lines', async () => {
    await run(['node', 'token-goat', 'session-slice', transcript, '--range', '1-3'])
    const printed = stdout.join('')
    expect(printed).not.toContain(AWS_KEY)
    expect(printed).toContain('HOME=/home/x')
    expect(printed).toContain(FENCE_OPEN)
  })

  it('answers a range with no turns in a readable line', async () => {
    await run(['node', 'token-goat', 'session-slice', transcript, '--range', '50-60'])
    expect(stdout.join('')).toContain('no turns in range')
  })

  it('redacts a secret in the --json form and keeps the output parseable', async () => {
    await run(['node', 'token-goat', 'session-slice', transcript, '--range', '1-3', '--json'])
    const printed = stdout.join('')
    expect(printed).not.toContain(AWS_KEY)
    expect(printed).toContain('HOME=/home/x')
    expect(() => JSON.parse(printed)).not.toThrow()
  })
})
