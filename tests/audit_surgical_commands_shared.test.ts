import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { NON_SURGICAL_COMMANDS, SURGICAL_COMMANDS } from '../src/harness_channels.js'
import { auditSessionCorpus } from '../src/session_audit.js'

// FORMAT-DERIVED: the transcript line shapes and the deny text are the ones tests/deny_outcomes.test.ts uses, which copies the large-file deny from hooks_read.ts; the PowerShell tool name is the one src/hooks_bash.ts registers its pre hook for.
const use = (id: string, name: string, input: Record<string, unknown>): string =>
  JSON.stringify({ type: 'assistant', message: { id: `msg_use_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const result = (id: string, content: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const errorResult = (id: string, content: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: true }] } })
const LARGE_DENY_TEXT = 'big.ts is very large (523KB). Use token-goat read/section/symbol to re-read surgically. Use Read with offset/limit to sample specific sections. To edit it anyway, use `token-goat replace "big.ts" --old-b64 <base64> --new-b64 <base64>`.'

let dir = ''

function project(name: string, shellTool: string, command: string, file: string): void {
  const p = path.join(dir, name)
  fs.mkdirSync(p)
  const lines = [
    use('r1', 'Read', { file_path: file }),
    errorResult('r1', LARGE_DENY_TEXT),
    use('s1', shellTool, { command }),
    result('s1', 'ok'),
  ]
  fs.writeFileSync(path.join(p, 'session.jsonl'), lines.join('\n') + '\n')
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-surgical-shared-'))
  project('jq-bash', 'Bash', 'token-goat json-query "docs/data.json" a.b', 'docs/data.json')
  project('jq-ps', 'PowerShell', 'token-goat json-query "docs/pdata.json" a.b', 'docs/pdata.json')
  project('sec-ps', 'PowerShell', 'token-goat section "docs/notes.md::Intro"', 'docs/notes.md')
  project('cat-ps', 'PowerShell', 'cat docs/plain.ts', 'docs/plain.ts')
  project('cat-bash', 'Bash', 'cat docs/plain2.ts', 'docs/plain2.ts')
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('deny outcome: a surgical command named by a refusal, on any shell tool', () => {
  it('counts json-query and a PowerShell section as substituted, and a plain read on either shell as shell_read', async () => {
    const s = await auditSessionCorpus({ dir })
    const row = s.denyOutcomes.find((r) => r.kind === 'large_file_deny')
    expect(row).toBeDefined()
    expect(row!.count).toBe(5)
    expect(row!.substitutedRate * row!.count).toBe(3)
    expect(row!.shellReadRate * row!.count).toBe(2)
  })
})

describe('the shared surgical command list', () => {
  it('has no command in both lists', () => {
    expect(SURGICAL_COMMANDS.filter((c) => NON_SURGICAL_COMMANDS.includes(c))).toEqual([])
  })

  it('classifies every registered command that a refusal or hint names', () => {
    const root = path.resolve(__dirname, '..', 'src')
    const registered = new Set<string>()
    for (const f of fs.readdirSync(root)) {
      if (!/^cli.*\.ts$/.test(f)) continue
      for (const m of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/\.command\('([a-z][a-z0-9-]*)[ ')]/g)) registered.add(m[1]!)
    }
    expect(registered.has('json-query')).toBe(true)
    const emitters = fs.readdirSync(root).filter((f) => /^(hooks|hook_|read_deny|hint)/.test(f) || f === 'call_streak.ts').map((f) => path.join(root, f))
    for (const f of fs.readdirSync(path.join(root, 'hints'))) emitters.push(path.join(root, 'hints', f))
    const named = new Map<string, string>()
    for (const f of emitters) {
      if (!f.endsWith('.ts')) continue
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:token-goat|tg) ([a-z][a-z0-9-]*)/g)) {
        if (registered.has(m[1]!)) named.set(m[1]!, path.basename(f))
      }
    }
    expect(named.size).toBeGreaterThan(5)
    const unclassified = [...named].filter(([c]) => !SURGICAL_COMMANDS.includes(c) && !NON_SURGICAL_COMMANDS.includes(c)).map(([c, f]) => `${c} (named in ${f})`)
    expect(unclassified).toEqual([])
  })
})
