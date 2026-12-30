/** A Copilot CLI async shell call is background work: never wrapped, and a started or still-running reply books no check result. PROVENANCE: FORMAT-DERIVED. The input field `mode (sync | async), initial_wait (number)` is listed in the shell tool help of the installed Copilot CLI 1.0.129 (cli-main.js, tool table). The three reply trailers are the patterns that same bundle's own parser matches (cli-main.js, the started, still_running and moved reasons); a finished run's trailer `<shellId: ID completed with exit code N>` is read off Copilot session logs. */
import { beforeEach, describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileEdit } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification } from '../src/verification_state.js'
import { makeHookEvent } from './helpers/hook-event.js'

beforeEach(() => clearModuleCaches())

function pre(harness: string, toolInput: Record<string, unknown>) {
  return makeHookEvent({ toolName: 'Bash', toolInput, sessionId: 'copilot-async-pre', agentId: undefined, raw: { _tg_harness: harness } })
}

describe('the pre hook leaves a Copilot CLI async call unwrapped', () => {
  it('async: passes unwrapped', () => {
    expect(preBashHandler(pre('copilot_cli', { command: 'rg "TODO" src/foo.ts', mode: 'async' })).hookType).toBe('pass')
  })
  it.each([
    [{ command: 'rg "TODO" src/foo.ts', mode: 'sync' }],
    [{ command: 'rg "TODO" src/foo.ts' }],
    [{ command: 'rg "TODO" src/foo.ts', mode: 'async-ish' }],
  ])('%j is wrapped as before', (toolInput) => {
    expect(preBashHandler(pre('copilot_cli', toolInput)).hookType).toBe('rewriteInput')
  })
})

describe('the post hook books a Copilot CLI result only for a finished command', () => {
  async function runsAfter(toolInput: Record<string, unknown>, response: string, harness = 'copilot_cli'): Promise<number> {
    const key = `copilot-async-post-${Math.random().toString(36).slice(2)}`
    loadSessionState(key)
    recordFileEdit('C:/proj/src/a.ts')
    saveSessionState(key)
    const event = makeHookEvent({
      eventName: 'post_tool_use',
      toolName: 'Bash',
      toolInput,
      sessionId: key,
      raw: { _tg_harness: harness, cwd: 'C:/proj', tool_name: 'Bash', tool_input: toolInput, tool_response: response },
    })
    await postBashHandler(event)
    saveSessionState(key)
    return evaluateVerification(key).runs.length
  }

  const started = 'Starting...\n<command started in background with shellId: 3. You will be automatically notified when it completes.>'
  const detached = '<command started in detached background with shellId: 4>'
  const still = 'partial\n<command with shellId: 5 is still running after 30 seconds. Use read_powershell to read more output.>'
  const moved = 'partial\n<command with shellId: 6 moved to background by the user.>'
  const finished = 'ok\n<shellId: 7 completed with exit code 0>'

  it('a finished run is booked, so the rows below are live', async () => {
    expect(await runsAfter({ command: 'npm test' }, finished)).toBe(1)
  })
  it.each([
    ['an async call with a started reply', { command: 'npm test', mode: 'async' }, started],
    ['an async call with a detached reply', { command: 'npm test', mode: 'async', detach: true }, detached],
    ['a sync call that outlived initial_wait', { command: 'npm test', mode: 'sync', initial_wait: 30 }, still],
    ['a call the user moved to the background', { command: 'npm test' }, moved],
    ['a started reply with no mode field', { command: 'npm test' }, started],
  ])('%s books no run', async (_name, toolInput, response) => {
    expect(await runsAfter(toolInput, response)).toBe(0)
  })
  it('a trailer line in the middle of the output is not read', async () => {
    expect(await runsAfter({ command: 'npm test' }, `${started}\nmore output\n<shellId: 7 completed with exit code 0>`)).toBe(1)
  })
  it('the same reply text on Claude Code is not read', async () => {
    expect(await runsAfter({ command: 'npm test' }, still, 'claude')).toBe(1)
  })
})
