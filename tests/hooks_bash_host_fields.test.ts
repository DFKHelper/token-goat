/** Which host field marks a background Bash call, and how Gemini CLI takes a rewritten command. Fixture provenance: CAPTURE-free; all FORMAT-DERIVED. (1) `is_background` is the argument of Qwen Code's and Gemini CLI's shell tool: https://github.com/QwenLM/qwen-code packages/core/src/tools/shell.ts and https://github.com/google-gemini/gemini-cli packages/core/src/tools/shell.ts (ShellToolParams.is_background). (2) Gemini CLI reads `hookSpecificOutput.tool_input` and merges it into the call's params with Object.assign: packages/core/src/hooks/types.ts BeforeToolHookOutput.getModifiedToolInput and packages/core/src/core/coreToolHookTriggers.ts (version 0.76.0-nightly.20261215.ga637190d5, read 2026-12-28); the after-tool hook is handed that same mutated object. (3) Claude Code's `run_in_background` is the Bash tool input of https://code.claude.com/docs/en/tools-reference. */
import { beforeEach, describe, expect, it } from 'vitest'

import { serializeOutput } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileEdit } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification } from '../src/verification_state.js'
import type { HookOutput } from '../src/types.js'
import { makeHookEvent } from './helpers/hook-event.js'

beforeEach(() => clearModuleCaches())

function pre(harness: string, toolInput: Record<string, unknown>) {
  return makeHookEvent({ toolName: 'Bash', toolInput, sessionId: 'host-fields', agentId: undefined, raw: { _tg_harness: harness } })
}

describe('a background call is never wrapped, whichever field the host sends', () => {
  it.each([
    ['claude', 'run_in_background'],
    ['qwen', 'is_background'],
    ['gemini', 'is_background'],
  ])('%s: %s true passes unwrapped', (harness, field) => {
    expect(preBashHandler(pre(harness, { command: 'npm run dev', [field]: true })).hookType).toBe('pass')
  })

  it.each([
    ['qwen', { is_background: false }],
    ['qwen', {}],
    ['gemini', { is_background: false }],
    ['gemini', {}],
  ])('%s: %j is wrapped as before', (harness, extra) => {
    expect(preBashHandler(pre(harness, { command: 'rg "TODO" src/foo.ts', ...extra })).hookType).toBe('rewriteInput')
  })
})

describe('the post hook knows a Qwen or Gemini background call has not finished', () => {
  async function runsAfter(field: string | null): Promise<number> {
    const key = `host-fields-post-${field ?? 'fg'}`
    loadSessionState(key)
    recordFileEdit('C:/proj/src/a.ts')
    saveSessionState(key)
    const toolInput = { command: 'npm test', ...(field === null ? {} : { [field]: true }) }
    const event = makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Bash',
      toolInput,
      sessionId: key,
      raw: { _tg_harness: 'qwen', cwd: 'C:/proj', tool_name: 'Bash', tool_input: toolInput, tool_response: { output: 'ok\n', exitCode: 0 } },
    })
    await postBashHandler(event)
    saveSessionState(key)
    return evaluateVerification(key).runs.length
  }

  it('records a foreground run, so the check below is live', async () => {
    expect(await runsAfter(null)).toBe(1)
  })

  it.each(['is_background', 'run_in_background'])('records no run for %s true', async (field) => {
    expect(await runsAfter(field)).toBe(0)
  })
})

// Qwen Code ends a foreground shell command at `timeout` milliseconds, 120000 when the call has none (DEFAULT_FOREGROUND_TIMEOUT_MS and the `params.timeout ?? ...` fallback in packages/core/src/tools/shell.ts, qwen-code 0.34.0 on main, read 2026-12-28), so the wrapper must end first to print what it captured.
describe('the wrapper limit under Qwen Code stays below the host limit', () => {
  function limitOf(harness: string, toolInput: Record<string, unknown>): number {
    const answer = preBashHandler(pre(harness, { command: 'rg "TODO" src/foo.ts', ...toolInput }))
    if (answer.hookType !== 'rewriteInput') throw new Error(`not wrapped: ${answer.hookType}`)
    const m = / --timeout (\d+) /.exec(String(answer.updatedInput['command']))
    if (m === null) throw new Error('no --timeout in the wrapped command')
    return Number(m[1])
  }

  it('a Qwen call with no timeout gets a limit under 120 s', () => {
    expect(limitOf('qwen', {})).toBeLessThan(120)
    expect(limitOf('qwen', {})).toBeGreaterThan(100)
  })

  it('a Qwen call with its own timeout gets a limit under that timeout', () => {
    expect(limitOf('qwen', { timeout: 900000 })).toBeLessThan(900)
    expect(limitOf('qwen', { timeout: 900000 })).toBeGreaterThan(880)
  })

  // The 3 s case wrapped at 1 s before and ended the call a host allowing 3 s; HAND-DERIVED boundary: 10000 ms is the last unwrapped value.
  it.each([3000, 10000])('a Qwen call with timeout %i runs unwrapped', (timeout) => {
    expect(() => limitOf('qwen', { timeout })).toThrow(/not wrapped/)
  })

  it.each([10001, 60000])('a Qwen call with timeout %i is still wrapped', (timeout) => {
    expect(limitOf('qwen', { timeout })).toBeGreaterThan(0)
  })

  it('other hosts still wrap a call with a short timeout', () => {
    expect(limitOf('claude', { timeout: 3000 })).toBeGreaterThan(0)
  })

  it.each(['claude', 'gemini', 'copilot_cli'])('%s keeps the limit it had', (harness) => {
    expect(limitOf(harness, { timeout: 900000 })).toBe(900)
  })

  // HAND-DERIVED from compressTimeoutSeconds: the 600 s config default, and the 7200 s bound for a host that sends no timeout of its own.
  it.each([['claude', 7200], ['gemini', 600], ['copilot_cli', 600]])('%s with no timeout keeps %i s', (harness, seconds) => {
    expect(limitOf(harness, {})).toBe(seconds)
  })
})

describe('serializeOutput for a rewritten Bash command', () => {
  const rewrite: HookOutput = { hookType: 'rewriteInput', updatedInput: { command: "token-goat compress -c 'npm test'", timeout: 5000 }, approve: false }

  it('hands Gemini CLI the command as tool_input and no updatedInput', () => {
    const answer = JSON.parse(serializeOutput(rewrite, 'pre_tool_use', 'gemini')) as { hookSpecificOutput: Record<string, unknown> }
    expect(answer.hookSpecificOutput['tool_input']).toEqual(rewrite.hookType === 'rewriteInput' ? rewrite.updatedInput : null)
    expect(answer.hookSpecificOutput['updatedInput']).toBeUndefined()
  })

  it.each(['claudecode', 'codex', 'copilot_cli', 'qwen', 'kimi', 'grok'] as const)('%s keeps updatedInput and gains no tool_input', (harness) => {
    const answer = JSON.parse(serializeOutput(rewrite, 'pre_tool_use', harness)) as { hookSpecificOutput: Record<string, unknown> }
    expect(answer.hookSpecificOutput['updatedInput']).toEqual({ command: "token-goat compress -c 'npm test'", timeout: 5000 })
    expect(answer.hookSpecificOutput['tool_input']).toBeUndefined()
  })

  it('Claude Code bytes are unchanged', () => {
    expect(serializeOutput(rewrite, 'pre_tool_use', 'claudecode')).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{"command":"token-goat compress -c \'npm test\'","timeout":5000}}}',
    )
  })
})
