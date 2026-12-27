// Provenance: HAND-DERIVED from POSIX sh word and quote rules: each spelling names the same target as a bare `rm -rf /`; the Copilot CLI payload shape (toolName, toolArgs as a JSON string) is FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts. The strings are data and are never run.
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { findShellSafetyViolation } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

const REFUSED = [
  'rm -rf "$HOME"',
  'rm -rf "${HOME}"',
  'rm -rf "/"',
  "rm -rf '/'",
  'rm -rf /*',
  'rm -rf //',
  'rm -rf /;',
  'rm -rf /&',
  'rm -rf /|cat',
  '(rm -rf /)',
  'rm -r -f /',
  'rm -rf -- /',
  'rm -fr -- "$HOME"',
  'rm -r / ; rm -rf /',
  'sudo rm --recursive --force /',
  'rm -rf ~',
  'rm -rf ~/',
  'rm -rf ~/*',
  'rm -rf $HOME/*',
  'rm -rf ${HOME}/*',
  'rm -rf "$HOME"/*',
  'rm -rf "${HOME}/"*',
  'rm -rf ~//* && echo done',
]

const ALLOWED = [
  'rm -rf /tmp/x',
  'rm -rf "/tmp/x"',
  'rm -rf "$HOME/cache"',
  'rm -rf ~/cache',
  'rm -rf ~/cache/*',
  'rm -rf ~/*.log',
  'rm -rf $HOME/*.log',
  'rm -rf "$HOME"/build/*',
  'rm -rf $HOMEWORK/*',
  'rm -rf /*.log',
  'rm -rf ./build',
  'rm -rf build',
  'rm -rf "~"',
  'rm -r /',
  'rm -f /',
  'echo "rm -rf /"',
  "echo 'rm -rf \"$HOME\"'",
  'echo "rm -rf /*"',
  'printf "%s" "rm -r -f /;"',
]

async function copilotDenies(command: string): Promise<boolean> {
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: process.cwd() })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout.includes('root-recursive-delete')
}

describe('root-recursive-delete refuses every spelling of the same target', () => {
  it.each(REFUSED)('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('root-recursive-delete')
  })

  it.each(REFUSED)('the Claude Code pre-tool Bash hook denies %s', (command) => {
    const result = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command } }))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('root-recursive-delete')
  })

  it.each(REFUSED)('the Copilot CLI preToolUse payload denies %s', async (command) => {
    expect(await copilotDenies(command)).toBe(true)
  })

  it.each(ALLOWED)('still allows %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe('root-recursive-delete')
  })

  it('Copilot CLI payload still allows a folder below the root and a quoted message', async () => {
    expect(await copilotDenies('rm -rf /tmp/x')).toBe(false)
    expect(await copilotDenies('echo "rm -rf /"')).toBe(false)
  })
})
