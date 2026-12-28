// Provenance: HAND-DERIVED env and payloads (synthetic session ids). The host-detection order is read from src/bridges/registry.ts::detectHarness (Claude Code signals win over GROK_SESSION_ID). UNVERIFIED: that the newest Grok hooks guide reads a top-level additionalContext on an allow comes from the dispatch brief, not from a guide read this run.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runAdapter, type AdapterHarness } from '../src/hook_adapters.js'
import { detectHarness } from '../src/bridges/registry.js'
import { CODEX_HOOK_SCRIPT } from '../src/bridges/codex.js'
import { GROK_HOOK_SCRIPT } from '../src/bridges/grok.js'
import { KIMI_HOOK_SCRIPT } from '../src/bridges/kimi.js'

const SAVED = { ...process.env }
const dirs: string[] = []

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in SAVED)) delete process.env[k]
  Object.assign(process.env, SAVED)
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

// What another agent leaves in the environment of a host it started: Claude Code's own session variable (detectHarness reads it first).
function startedInsideClaudeCode(): void {
  process.env['CLAUDE_CODE_SESSION_ID'] = 'outer-claude-session-w439'
  delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
}

const BASH_INPUT = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's-w439' })
const COPILOT_INPUT = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command: 'ls' }), cwd: process.cwd(), sessionId: 's-w439' })

async function hostSeenByRelay(harness: AdapterHarness, event: string, input: string): Promise<string> {
  let seen = ''
  await runAdapter(harness, { event, input }, { early: () => 0, relay: async () => { seen = detectHarness(); return '{}' } })
  return seen
}

describe('the hook server names each host it answers for, whatever agent started it', () => {
  it.each([
    ['grok', 'pre_tool_use', BASH_INPUT, 'grok'],
    ['codex', 'pre_tool_use', BASH_INPUT, 'codex'],
    ['kimi', 'pre_tool_use', BASH_INPUT, 'kimi'],
    ['copilot_cli', 'preToolUse', COPILOT_INPUT, 'copilot_cli'],
  ] as const)('%s adapter relays under its own host name', async (harness, event, input, expected) => {
    startedInsideClaudeCode()
    expect(await hostSeenByRelay(harness, event, input)).toBe(expected)
  })
})

function entryAnswering(dir: string, body: string): string {
  const entry = join(dir, 'token-goat.cjs')
  writeFileSync(entry, `process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(${body}) })\n`, 'utf8')
  return entry
}

function runShim(script: string, event: string, body: string, env: NodeJS.ProcessEnv): string {
  const dir = mkdtempSync(join(tmpdir(), 'tg-grok-inside-'))
  dirs.push(dir)
  const entry = entryAnswering(dir, body)
  writeFileSync(join(dir, 'shim.cjs'), script, 'utf8')
  const res = spawnSync(process.execPath, [join(dir, 'shim.cjs'), event, entry], { cwd: dir, input: BASH_INPUT, encoding: 'utf8', timeout: 15000, env })
  expect(res.error).toBeUndefined()
  return res.stdout
}

// The entry reports the host name it was started under, as the relay would see it.
const REPORT_HOST = `JSON.stringify({ hookSpecificOutput: { additionalContext: 'host=' + (process.env.TOKEN_GOAT_HARNESS_OVERRIDE || 'none') } })`

describe('the installed shims name their host to the relay', () => {
  it.each([
    ['GROK_HOOK_SCRIPT', GROK_HOOK_SCRIPT, 'grok'],
    ['CODEX_HOOK_SCRIPT', CODEX_HOOK_SCRIPT, 'codex'],
    ['KIMI_HOOK_SCRIPT', KIMI_HOOK_SCRIPT, 'kimi'],
  ] as const)('%s runs under its own host name even from inside Claude Code', (_name, script, host) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_SESSION_ID: 'outer-claude-session-w439' }
    delete env['TOKEN_GOAT_HARNESS_OVERRIDE']
    const out = runShim(script, 'post_tool_use', REPORT_HOST, env)
    expect(out).toContain(`host=${host}`)
  })
})

describe('Grok gets a hint on an allowed call', () => {
  const HINT = 'token-goat: use `token-goat read "file::symbol"` for one function'
  const SHAPES: ReadonlyArray<readonly [string, string]> = [
    ['additionalContext', JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: HINT } })],
    ['systemMessage', JSON.stringify({ systemMessage: HINT })],
  ]

  it('both hint shapes are present', () => {
    expect(SHAPES).toHaveLength(2)
  })

  it.each(SHAPES)('the adapter sends a hint that arrives as %s', async (_shape, relayed) => {
    const res = await runAdapter('grok', { event: 'pre_tool_use', input: BASH_INPUT }, { early: () => 0, relay: async () => relayed })
    expect(res.exit).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual({ decision: 'allow', additionalContext: HINT })
  })

  it.each(SHAPES)('the shim sends a hint that arrives as %s', (_shape, relayed) => {
    const out = runShim(GROK_HOOK_SCRIPT, 'pre_tool_use', JSON.stringify(relayed), { ...process.env })
    expect(JSON.parse(out)).toEqual({ decision: 'allow', additionalContext: HINT })
  })

  it('a call with no hint still answers the bare allow, and a deny keeps its exit code and reason', async () => {
    const bare = await runAdapter('grok', { event: 'pre_tool_use', input: BASH_INPUT }, { early: () => 0, relay: async () => '{}' })
    expect(bare).toEqual({ stdout: '{"decision":"allow"}', exit: 0 })
    const deny = await runAdapter('grok', { event: 'pre_tool_use', input: BASH_INPUT }, { early: () => 0, relay: async () => '{"decision":"block","reason":"[tg] no"}' })
    expect(deny).toEqual({ stdout: '{"decision":"deny","reason":"[tg] no"}', exit: 2 })
  })
})
