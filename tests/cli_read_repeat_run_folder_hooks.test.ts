// A surgical read that names no file answers from the folder it ran in, so the same command run in two folders is no repeat, and a second run in one folder is. Driven through the real pre and post Bash hooks for a Claude Code payload and a Copilot CLI payload. Provenance: HAND-DERIVED row order; payload shapes FORMAT-DERIVED from src/hook_adapters.ts (copilotCli input) as in tests/bash_unstored_copy_names_no_id.test.ts, not captured Copilot payloads.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const COMMAND = 'token-goat map --compact'
const REPEAT = /already ran this exact/
const OUTPUT = 'src/a.ts\nsrc/b.ts\n'

type Host = 'claudecode' | 'copilot_cli'

/** The text a pre hook handed the model for the command run in `cwd`, whichever channel it used. */
async function pre(host: Host, cwd: string): Promise<string> {
  if (host === 'claudecode') {
    const out = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, sessionId: 's-repeat', raw: { cwd, tool_name: 'Bash', tool_input: { command: COMMAND } } }))
    return JSON.stringify(out)
  }
  registerHook('pre_tool_use', preBashHandler, { toolName: 'Bash' })
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command: COMMAND }), cwd, sessionId: 's-repeat-copilot' })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout
}

/** Run the post hook for the command finished in `cwd`, so the session books it as read. */
async function post(host: Host, cwd: string): Promise<void> {
  if (host === 'claudecode') {
    await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, sessionId: 's-repeat', raw: { cwd, tool_name: 'Bash', tool_input: { command: COMMAND }, tool_response: OUTPUT } }))
    return
  }
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command: COMMAND }), toolResult: { resultType: 'success', textResultForLlm: OUTPUT }, cwd, sessionId: 's-repeat-copilot' })
  await runAdapter('copilot_cli', { event: 'postToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
}

describe('a map command in two folders is no repeat', () => {
  let base: string
  let folderA: string
  let folderB: string
  const savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  const savedSession = process.env['CLAUDE_CODE_SESSION_ID']

  beforeEach(() => {
    clearModuleCaches()
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repeat-folder-'))
    folderA = path.join(base, 'a')
    folderB = path.join(base, 'b')
    fs.mkdirSync(folderA)
    fs.mkdirSync(folderB)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
    // The relay seeds the session id for a non-Claude host; put back what the run started with.
    if (savedSession === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
    else process.env['CLAUDE_CODE_SESSION_ID'] = savedSession
    fs.rmSync(base, { recursive: true, force: true })
  })

  for (const host of ['claudecode', 'copilot_cli'] as const) {
    it(`${host}: the second folder is not called a repeat, a third run there is`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      const forward = (p: string): string => p.replaceAll(path.sep, '/')
      await post(host, forward(folderA))
      // First after the run in A, before any repeat hint was shown, so a hint-once memory cannot hide a wrong answer.
      expect(await pre(host, forward(folderB))).not.toMatch(REPEAT)
      await post(host, forward(folderB))
      expect(await pre(host, forward(folderB))).toMatch(REPEAT)
      // The same folder again is the control: this host does call that a repeat, so the first assertion is not vacuous.
      expect(await pre(host, forward(folderA))).toMatch(REPEAT)
    })
  }
})
