import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { costPerCall, parseTranscript, repeatedUncompressedBashCommands } from '../src/waste.js'
import { storeBashOutputSync, withRequestGitState } from '../src/bash_output_cache.js'

// Provenance: HAND-DERIVED. The PowerShell tool reports the same `command` input as Bash (https://code.claude.com/docs/en/hooks.md, PowerShell section); the post hook keys it under shell 'ps'.
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-waste-shell-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function transcript(calls: Array<{ id: string; name: string; command: string }>): string {
  const lines: string[] = []
  for (const c of calls) {
    lines.push(JSON.stringify({ cwd: dir, message: { role: 'assistant', content: [{ type: 'tool_use', id: c.id, name: c.name, input: { command: c.command } }] } }))
    lines.push(JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: [{ type: 'text', text: 'x'.repeat(100) }] }] } }))
  }
  const file = path.join(dir, 't.jsonl')
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return file
}

const BS = String.fromCharCode(92)

describe('repeatedUncompressedBashCommands keys by the recorded call shell', () => {
  it('groups a PowerShell command written with a backslash path and a slash path', async () => {
    const file = transcript([
      { id: 'a', name: 'PowerShell', command: `Get-Content src${BS}a.ts` },
      { id: 'b', name: 'PowerShell', command: 'Get-Content src/a.ts' },
    ])
    const flagged = await repeatedUncompressedBashCommands(costPerCall(parseTranscript(file)))
    expect(flagged).toHaveLength(1)
    expect(flagged[0]).toMatchObject({ normalized: 'Get-Content src/a.ts', count: 2 })
  })

  it('finds the output the post hook stored under the ps key', async () => {
    const cmd = `Get-Content src${BS}a.ts`
    withRequestGitState(() => storeBashOutputSync(cmd, 'out', 0, dir), 'ps')
    const file = transcript([
      { id: 'a', name: 'PowerShell', command: cmd },
      { id: 'b', name: 'PowerShell', command: cmd },
    ])
    expect(await repeatedUncompressedBashCommands(costPerCall(parseTranscript(file)))).toHaveLength(0)
  })

  it('keeps a posix backslash apart from a slash', async () => {
    const file = transcript([
      { id: 'a', name: 'Bash', command: `ls src${BS}a` },
      { id: 'b', name: 'Bash', command: 'ls src/a' },
    ])
    expect(await repeatedUncompressedBashCommands(costPerCall(parseTranscript(file)))).toHaveLength(0)
  })
})
