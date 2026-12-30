// Provenance: HAND-DERIVED from POSIX sh rules (a backslash before a newline joins the lines, an unquoted # at the start of a word starts a comment, a pipe feeds the next command) and from PowerShell (a backtick before a newline continues the line, # starts a comment); the Copilot CLI payload shape (toolName, toolArgs as a JSON string) is FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts. The strings are data and are never run.
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { findShellSafetyViolation } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

const B = String.fromCharCode(92)
const TICK = String.fromCharCode(96)

const REFUSED = [
  'rm -rf build ' + B + '\n  ~',
  'rm -rf build ' + B + '\r\n  ~',
  'rm -rf build ' + B + '\n  dist ' + B + '\n  $HOME',
  'rm -rf build ' + B + '\n  /',
  'Remove-Item -Recurse -Force build ' + TICK + '\n  $HOME',
  'Remove-Item -Recurse -Force build ' + TICK + '\r\n  ~',
  'Remove-Item -Recurse -Force build C:' + B + '\n',
  'rm -rf build\n~ ; rm -rf ~',
  'rm -rf {build,#,~}',
  'rm -rf a#b ~',
  'rm -rf build a#b ~',
  'echo rm -rf ~ | sh',
  'printf rm -rf ~ | bash',
  'echo rm -rf ~ ; rm -rf build ~',
  'echo $(rm -rf build ~)',
  'echo rm -rf ~ ' + TICK + 'date' + TICK,
  'echo rm -rf ~ $(date)',
  'echo done && rm -rf build ~',
  'echo rm -rf ~ > run.sh && sh run.sh',
  'echo rm -rf ~ >> run.sh; sh run.sh',
  'printf rm -rf ~ >run.sh && sh run.sh',
  'echo rm -rf ~ &> run.sh && sh run.sh',
  'echo rm -rf ~ 2> run.sh && sh run.sh',
]

const ALLOWED = [
  'rm -rf build # not /',
  'rm -rf build # remove ~ later',
  'rm -rf build #~',
  'rm -rf build\t# $HOME',
  'rm -rf build; # ~',
  'rm -rf build ' + B + '\n  dist',
  'rm -rf build ' + B + '\r\n  dist',
  'Remove-Item -Recurse -Force build ' + TICK + '\n  dist',
  'echo rm -rf ~',
  'echo rm -rf build /',
  'printf rm -rf build $HOME',
  'echo -n rm -rf build ~',
  'echo rm -rf ~ > /dev/null',
  'echo rm -rf ~ 2>&1',
  'echo rm -rf ~ >&2',
]

async function copilotRule(command: string): Promise<boolean> {
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: process.cwd() })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout.includes('root-recursive-delete')
}

describe('a delete is read across lines and comments', () => {
  it.each(REFUSED)('refuses %j', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('root-recursive-delete')
  })

  it.each(ALLOWED)('allows %j', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe('root-recursive-delete')
  })

  it('the Claude Code pre-tool Bash hook denies a continued delete naming the home folder and allows a comment', () => {
    const denied = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: 'rm -rf build ' + B + '\n  ~' } }))
    expect(denied.hookType).toBe('deny')
    if (denied.hookType === 'deny') expect(denied.message).toContain('root-recursive-delete')
    const allowed = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: 'rm -rf build # not /' } }))
    expect(allowed.hookType).not.toBe('deny')
  })

  it('the Copilot CLI preToolUse payload denies a continued delete naming the home folder and allows a comment', async () => {
    expect(await copilotRule('rm -rf build ' + B + '\n  ~')).toBe(true)
    expect(await copilotRule('rm -rf build # not /')).toBe(false)
  })

  it('the Claude Code pre-tool Bash hook denies a root delete echoed into a script and allows a plain echo', () => {
    const denied = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: 'echo rm -rf ~ > run.sh && sh run.sh' } }))
    expect(denied.hookType).toBe('deny')
    const allowed = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: 'echo rm -rf ~' } }))
    expect(allowed.hookType).not.toBe('deny')
  })

  it('the Copilot CLI preToolUse payload denies a root delete echoed into a script and allows a plain echo', async () => {
    expect(await copilotRule('echo rm -rf ~ >> run.sh; sh run.sh')).toBe(true)
    expect(await copilotRule('echo rm -rf ~')).toBe(false)
  })
})
