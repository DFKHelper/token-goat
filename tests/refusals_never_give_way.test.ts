// Provenance: HAND-DERIVED. The payload keys (session_id, tool_name, tool_input, hook_event_name) follow tests/unbounded_walk_deny.test.ts, itself shaped from src/bridges/copilot_cli.ts's translation; the commands are the captured `find / -name ...` from that file and the cloud metadata address named in src/hooks_fetch.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayInProcess } from '../src/relay.js'
import { invalidateConfigCache } from '../src/config.js'

describe('a policy refusal never gives way to the repeat-deny circuit breaker', () => {
  let project: string
  let seq = 0

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'tg-never-give-way-'))
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '')
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'claude-vscode')
    invalidateConfigCache()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    invalidateConfigCache()
    rmSync(project, { recursive: true, force: true })
  })

  function payload(toolName: string, toolInput: Record<string, unknown>): Record<string, unknown> {
    seq += 1
    return { session_id: `never-give-way-${seq}-${Math.random().toString(36).slice(2, 10)}`, cwd: project, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput }
  }

  async function sendThrice(host: string, body: Record<string, unknown>): Promise<string[]> {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', host)
    const outs: string[] = []
    for (let i = 0; i < 3; i += 1) outs.push(await relayInProcess('pre_tool_use', body))
    return outs
  }

  const blocked = (out: string): boolean => (JSON.parse(out) as { decision?: string }).decision === 'block'

  it.each([['claudecode'], ['copilot_cli']])('refuses a whole-disk walk on the third identical call (%s)', async (host) => {
    const outs = await sendThrice(host, payload('Bash', { command: 'find / -name x' }))
    expect(outs.map(blocked)).toEqual([true, true, true])
    expect(outs[2]).not.toContain('Circuit breaker')
  })

  it.each([['claudecode'], ['copilot_cli']])('refuses a home-directory walk on the third identical call (%s)', async (host) => {
    const outs = await sendThrice(host, payload('Bash', { command: 'find ~ -type f' }))
    expect(outs.map(blocked)).toEqual([true, true, true])
    expect(outs[2]).not.toContain('Circuit breaker')
  })

  it.each([['claudecode'], ['copilot_cli']])('refuses a new mock credential once and says an identical retry passes, so the breaker is never what lets it through (%s)', async (host) => {
    const body = payload('Write', { file_path: join(project, 'src', 'config.ts'), content: 'export const API_KEY = "mock-placeholder-value"\n' })
    const outs = await sendThrice(host, body)
    expect(outs.map(blocked)).toEqual([true, false, false])
    expect(outs[0]).toContain('an identical retry of this write passes')
    expect(outs.join('')).not.toContain('Circuit breaker')
  })

  it.each([['claudecode'], ['copilot_cli']])('refuses the cloud metadata endpoint on the third identical WebFetch (%s)', async (host) => {
    const outs = await sendThrice(host, payload('WebFetch', { url: 'http://169.254.169.254/latest/meta-data/', prompt: 'x' }))
    expect(outs.map(blocked)).toEqual([true, true, true])
    expect(outs[2]).not.toContain('Circuit breaker')
  })
})
