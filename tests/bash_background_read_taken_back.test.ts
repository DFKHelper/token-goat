/** A Bash read moved to the background answered the model with no lines yet, so the line range the pre hook booked for it comes back out (hooks_bash_post.ts postBashHandler). Fixture provenance: - The Claude Code answer `tool_response.backgroundTaskId` is the CAPTURE key listed in src/hooks_common.ts and used in tests/bash_real_outcome_booking.test.ts (FORMAT-DERIVED there); no capture of a `run_in_background: true` answer was found. - Copilot CLI sends no such field (none seen), so its row is the plain finished read, which keeps the range: the call runs as before. - The sed command and its line range are HAND-DERIVED. */
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileLineRanges } from '../src/session.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const LICENSE = path.join(REPO, 'LICENSE')
const COMMAND = "sed -n '180,260p' LICENSE"

function pre(sessionId: string) {
  return makeHookEvent({ toolName: 'Bash', toolInput: { command: COMMAND }, sessionId, raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command: COMMAND } } })
}

function post(sessionId: string, toolResponse: Record<string, unknown>) {
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, sessionId, raw: { cwd: REPO, tool_name: 'Bash', tool_input: { command: COMMAND }, tool_response: toolResponse } })
}

beforeEach(() => clearModuleCaches())

describe.each([
  ['claude', 'claude-bg-take-back', { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'bg-1' }, []],
  ['copilot', 'copilot-bg-take-back', { stdout: 'line\n'.repeat(81), exitCode: 0 }, [[180, 260]]],
])('%s: a read moved to the background', (_host, sid, response, kept) => {
  it('keeps the booked line range only when the lines were delivered', async () => {
    preBashHandler(pre(sid))
    await postBashHandler(post(sid, response))
    expect(getFileLineRanges(LICENSE)).toEqual(kept)
  })
})
