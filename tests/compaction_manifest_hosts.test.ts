import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The session manifest reaches the model once after a compaction on every host, by whichever channel that host reads. Provenance: HAND-DERIVED for the payload fields (session_id, trigger, tool fields are the shapes relayInProcess already takes in tests/pending_context.test.ts), not proven against a running host. The channel facts are FORMAT-DERIVED: Qwen Code reads hookSpecificOutput.additionalContext from a hook's stdout (https://github.com/QwenLM/qwen-code docs/users/features/hooks.md, read by src/bridges/qwen_install.ts's header); Gemini CLI's PreCompress and Kimi's PreCompact responses are not read by the host (src/harness_channels.ts), so the manifest is queued and given on the next channel that is read. Each row drives relayInProcess, the production path from the compaction event to the next prompt or tool call. */

describe('manifest after compaction, per host (through the real relay)', () => {
  let home: string
  let prevHome: string | undefined
  let prevHarness: string | undefined

  beforeEach(() => {
    prevHome = process.env['TOKEN_GOAT_HOME']
    prevHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    home = mkdtempSync(join(tmpdir(), 'tg-compact-hosts-'))
    process.env['TOKEN_GOAT_HOME'] = home
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = prevHome
    if (prevHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = prevHarness
    rmSync(home, { recursive: true, force: true })
  })

  const count = (text: string, needle: string): number => text.split(needle).length - 1

  async function compact(harness: string, sid: string): Promise<string> {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harness
    const { clearPerRequestCaches } = await import('../src/reset.js')
    clearPerRequestCaches()
    const { relayInProcess } = await import('../src/relay.js')
    return relayInProcess('pre_compact', { session_id: sid, trigger: 'auto', cwd: home })
  }

  async function toolCall(sid: string): Promise<string> {
    const { relayInProcess } = await import('../src/relay.js')
    return relayInProcess('post_tool_use', { session_id: sid, tool_name: 'TgCompactHostProbe', tool_input: {}, tool_response: { output: 'raw' }, cwd: home })
  }

  async function prompt(sid: string): Promise<string> {
    const { relayInProcess } = await import('../src/relay.js')
    return relayInProcess('user_prompt_submit', { session_id: sid, prompt: 'carry on', cwd: home })
  }

  it('gemini: queues at compaction and gives the manifest on the next tool call, once', async () => {
    const { MANIFEST_RECOVERY_PREAMBLE, MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const sid = 'hosts-gemini'
    const atCompact = await compact('gemini', sid)
    expect(atCompact).not.toContain(MANIFEST_PREAMBLE)
    expect(atCompact).not.toContain(MANIFEST_RECOVERY_PREAMBLE)
    const first = await toolCall(sid)
    expect(count(first, MANIFEST_RECOVERY_PREAMBLE)).toBe(1)
    expect(count(await toolCall(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(0)
  })

  it('kimi: queues at compaction and gives the manifest on the next prompt, once', async () => {
    const { MANIFEST_RECOVERY_PREAMBLE, MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const sid = 'hosts-kimi'
    const atCompact = await compact('kimi', sid)
    expect(atCompact).not.toContain(MANIFEST_PREAMBLE)
    expect(atCompact).not.toContain(MANIFEST_RECOVERY_PREAMBLE)
    const first = await prompt(sid)
    expect(count(first, MANIFEST_RECOVERY_PREAMBLE)).toBe(1)
    expect(count(await prompt(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(0)
    expect(count(await toolCall(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(0)
  })

  it('kimi: still gives the manifest on a tool call that comes before any prompt, once', async () => {
    const { MANIFEST_RECOVERY_PREAMBLE } = await import('../src/manifest.js')
    const sid = 'hosts-kimi-tool'
    await compact('kimi', sid)
    expect(count(await toolCall(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(1)
    expect(count(await prompt(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(0)
  })

  it('qwen: answers the compaction with hookSpecificOutput.additionalContext, which Qwen Code reads', async () => {
    const { MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const out = JSON.parse(await compact('qwen', 'hosts-qwen')) as Record<string, unknown>
    expect(out['systemMessage']).toBeUndefined()
    const specific = out['hookSpecificOutput'] as Record<string, unknown>
    expect(specific['hookEventName']).toBe('PreCompact')
    expect(String(specific['additionalContext'])).toContain(MANIFEST_PREAMBLE)
  })

  // Provenance: HAND-DERIVED from the pre-change behaviour; these hosts' bytes must not move.
  it('claude code: still answers the compaction with the manifest as raw stdout text', async () => {
    const { MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const out = await compact('claudecode', 'hosts-claude')
    expect(out.startsWith(MANIFEST_PREAMBLE), out.slice(0, 200)).toBe(true)
  })

  it('copilot cli: still answers the compaction with nothing and queues the manifest for the next prompt', async () => {
    const { MANIFEST_RECOVERY_PREAMBLE, MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const sid = 'hosts-copilot'
    const out = await compact('copilot_cli', sid)
    expect(out).not.toContain(MANIFEST_PREAMBLE)
    expect(count(await prompt(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(1)
  })

  it('codex: still answers the compaction with nothing and queues the manifest for the next tool call', async () => {
    const { MANIFEST_RECOVERY_PREAMBLE, MANIFEST_PREAMBLE } = await import('../src/manifest.js')
    const sid = 'hosts-codex'
    const out = await compact('codex', sid)
    expect(out).not.toContain(MANIFEST_PREAMBLE)
    expect(count(await prompt(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(0)
    expect(count(await toolCall(sid), MANIFEST_RECOVERY_PREAMBLE)).toBe(1)
  })
})
