/** The compression profile (`compression.profile`) reaches the output shortening that runs after a command, not only the `token-goat compress` wrapper: a stricter profile keeps fewer lines on every host. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { configPath } from '../src/constants.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

// HAND-DERIVED: 800 distinct lines, so no repeat can be folded away and only the profile's line cap decides how many survive; the caps are 50 (aggressive), 200 (balanced) and 500 (minimal) in tool_filters/dispatch.ts.
const BODY = Array.from({ length: 800 }, (_, i) => `entry ${String(i).padStart(4, '0')}: ${'abcdefghij'.repeat(4)} marker-${i * 7919}`).join('\n') + '\n'
// A pipeline and a joined command: the shapes whose shortening runs through the post hook's own path.
const COMMANDS = ['grep entry app.log | sort', 'cat app.log && echo done']

type Host = 'claudecode' | 'copilot_cli' | 'vscode'
const HOSTS: Host[] = ['claudecode', 'copilot_cli', 'vscode']
let seq = 0

beforeEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(configPath(), { force: true })
  invalidateConfigCache()
})

function setProfile(profile: string): void {
  mkdirSync(path.dirname(configPath()), { recursive: true })
  writeFileSync(configPath(), `[compression]\nprofile = "${profile}"\n`, 'utf-8')
  invalidateConfigCache()
}

async function keptLines(host: Host, command: string): Promise<number> {
  seq += 1
  // CAPTURE-SHAPED: the Claude Code envelope is recorded in tests/hooks_real_harness_payload_shape.test.ts; FORMAT-DERIVED for Copilot CLI and VS Code Chat, whose bridge hands the post hook a string result under `_tg_harness`, as tests/bash_real_outcome_booking.test.ts feeds it.
  const response: unknown = host === 'claudecode' ? { stdout: BODY, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } : BODY
  const event = makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: `s-profile-${process.pid}-${seq}`,
    raw: { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command }, tool_response: response, ...(host === 'claudecode' ? {} : { _tg_harness: host }) },
  })
  const out = await postBashHandler(event)
  const body = out.hookType === 'rewriteOutput' ? out.updatedOutput : BODY
  return body.split('\n').length
}

for (const host of HOSTS) {
  describe(`post hook shortening on ${host}`, () => {
    for (const command of COMMANDS) {
      it(`keeps fewer lines under a stricter profile for ${command}`, async () => {
        setProfile('aggressive')
        const aggressive = await keptLines(host, command)
        setProfile('balanced')
        const balanced = await keptLines(host, command)
        setProfile('minimal')
        const minimal = await keptLines(host, command)
        // The unshortened body is 801 lines. The generic filter's own 2000-token cap holds balanced and minimal to the same length, so only the aggressive cap of 50 lines can show.
        expect(aggressive).toBeLessThan(balanced)
        expect(aggressive).toBeLessThan(minimal)
        expect(balanced).toBeLessThan(801)
      })
    }
  })
}
