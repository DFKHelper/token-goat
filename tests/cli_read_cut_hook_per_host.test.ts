/** A cut `token-goat read` (a --grep, --max-lines or pipe) is no repeat of the plain read, and the same command twice still is, judged through both hooks for each host's payload shape. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'

// Provenance: HAND-DERIVED commands and file body. The envelopes are CAPTURE for Claude Code (Bash tool_response keys, tests/hooks_real_harness_payload_shape.test.ts) and FORMAT-DERIVED for Copilot CLI (tool_name 'bash' plus the _tg_harness marker the relay adds, tests/fixtures/harness_hook_payloads.ts).
const BODY = 'export function foo(): number { return 1 }\n' + Array.from({ length: 30 }, (_, i) => `export const value${i} = ${i}`).join('\n')
const REPEAT_NOTE = 'You already ran this exact `token-goat read` query'

type Host = 'claude_code' | 'copilot_cli'
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function event(host: Host, sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use'): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: host === 'claude_code' ? 'Bash' : 'bash', tool_input: { command } }
  if (host === 'copilot_cli') raw['_tg_harness'] = 'copilot_cli'
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: 'export function foo(): number { return 1 }', stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

function note(out: HookOutput): string {
  return out.hookType === 'context' ? out.context : ''
}

function setup(): { root: string; sid: string; plain: string } {
  clearModuleCaches()
  const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cli-cut-')))
  dirs.push(root)
  fs.writeFileSync(path.join(root, 'x.ts'), BODY)
  return { root, sid: `s-cli-cut-${process.pid}-${Math.random().toString(36).slice(2)}`, plain: 'token-goat read x.ts::foo' }
}

describe.each(['claude_code', 'copilot_cli'] as const)('a cut token-goat read through the %s hooks', (host) => {
  it.each([
    ['--grep', ' --grep value'],
    ['--max-lines', ' --max-lines 5'],
    ['a pipe to head', ' | head -5'],
  ])('is not a repeat of the plain read once the plain one ran (%s)', async (_label, cut) => {
    const { root, sid, plain } = setup()
    await asHook(sid, () => postBashHandler(event(host, sid, root, plain, 'post_tool_use')))
    expect(note(await asHook(sid, () => preBashHandler(event(host, sid, root, plain + cut, 'pre_tool_use'))))).not.toContain(REPEAT_NOTE)
    // Positive control: the plain read itself is the repeat, so a run that stopped booking reads fails here.
    expect(note(await asHook(sid, () => preBashHandler(event(host, sid, root, plain, 'pre_tool_use'))))).toContain(REPEAT_NOTE)
  })

  it('does not take the plain read for a repeat of a cut one that ran first', async () => {
    const { root, sid, plain } = setup()
    const cut = plain + ' --grep value'
    await asHook(sid, () => postBashHandler(event(host, sid, root, cut, 'post_tool_use')))
    expect(note(await asHook(sid, () => preBashHandler(event(host, sid, root, plain, 'pre_tool_use'))))).not.toContain(REPEAT_NOTE)
  })

  it('still flags the same cut command run twice', async () => {
    const { root, sid, plain } = setup()
    const cut = plain + ' --grep value'
    await asHook(sid, () => postBashHandler(event(host, sid, root, cut, 'post_tool_use')))
    expect(note(await asHook(sid, () => preBashHandler(event(host, sid, root, cut, 'pre_tool_use'))))).toContain(REPEAT_NOTE)
  })
})
