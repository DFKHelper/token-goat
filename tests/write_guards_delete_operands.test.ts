// Provenance: HAND-DERIVED from POSIX sh word rules (an unquoted ~ and $HOME expand to the home folder, every operand of rm is deleted) and from PowerShell's Remove-Item (-Path takes a comma list, options may follow operands); the Copilot CLI payload shape (toolName, toolArgs as a JSON string) is FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts. The strings are data and are never run.
import { describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { findShellSafetyViolation, shellScanWork } from '../src/write_guards.js'
import { makeHookEvent } from './helpers/hook-event.js'

const B = String.fromCharCode(92)

const REFUSED = [
  // The row this work flips: a build folder first, the home folder second.
  'rm -rf build ~',
  'rm -rf build /',
  'rm -rf build "$HOME"',
  'rm -rf build $HOME',
  'rm -rf build ${HOME}',
  'rm -rf build ~/',
  'rm -rf build ~/*',
  'rm -rf build /*',
  'rm -rf build dist /',
  'rm -rf /tmp/x ~',
  'rm -rf "my build" ~',
  'rm -rf "my build" "$HOME"',
  // Options after operands, and after `--`.
  'rm build / -rf',
  'rm build ~ -r -f',
  'rm -rf -- build /',
  'rm -rf -- build ~',
  'sudo rm -rf build /',
  'rm -rf build C:/',
  'rm -rf build /c/',
  'rm -rf build /c',
  'rm -rf build "C:/"',
  'rm -rf build > /dev/null ~',
  'rm -rf build %USERPROFILE%',
  'rm -rf build $env:USERPROFILE',
  'rm -rf {build,~}',
  'rm -rf build "${HOME}"/',
  'rm -rf build $HOME/',
  'sudo -u root rm -rf build ~',
  'cd /tmp && rm -rf build ~',
  'ls | xargs rm -rf ~ build',
  'rm -rf build ~root',
  'ri -Recurse build,~',
  'rm -rf build /tmp/../',
  'rm -rf build ~ && echo done',
  'echo start; rm -rf build ~',
  'Remove-Item -Recurse -Force build, $HOME',
  'Remove-Item -Recurse -Force build,~',
  'Remove-Item -Recurse -Force build,C:' + B,
  'Remove-Item -Recurse -Force "C:' + B + 'Program Files",C:' + B,
  'Remove-Item build,$env:USERPROFILE -Recurse -Force',
  'Remove-Item -Path build,%USERPROFILE% -Recurse',
  'Remove-Item -Recurse -Force -Path build, /',
  'Remove-Item -Recurse -Force build C:/',
  'rm -Recurse -Force build,$HOME',
]

const ALLOWED = [
  // The row this work must not flip.
  'rm -rf build',
  'rm -rf build dist',
  'rm -rf /tmp/x /tmp/y',
  'rm -rf ~/cache build',
  'rm -rf "my build" "other dir"',
  'rm -rf build ~/*.log',
  'rm -rf build "~"',
  'rm -rf build $HOMEWORK/x',
  'rm -r build /',
  'rm -f build /',
  'rm build ~',
  'echo "rm -rf build /"',
  "echo 'rm -rf build ~'",
  'Remove-Item -Recurse -Force build, dist',
  'Remove-Item -Recurse -Force C:' + B + 'Temp' + B + 'x',
  'Remove-Item -Force C:' + B,
  'Remove-Item build,$HOME',
  'rm -rf build; ls ~',
  'rm -rf build && cd /',
  'rm -rf build 2>/dev/null',
  'rm -rf build >/dev/null',
]

async function copilotDenies(command: string): Promise<boolean> {
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: process.cwd() })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout.includes('root-recursive-delete')
}

describe('a delete is judged on every folder it names', () => {
  it.each(REFUSED)('refuses %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).toBe('root-recursive-delete')
  })

  it.each(ALLOWED)('still allows %s', (command) => {
    expect(findShellSafetyViolation(command)?.rule).not.toBe('root-recursive-delete')
  })

  it('the Claude Code pre-tool Bash hook denies a build folder and then the home folder', () => {
    const command = 'rm -rf build ~'
    const result = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command } }))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('root-recursive-delete')
  })

  it('the Claude Code pre-tool Bash hook allows a build folder alone', () => {
    const result = preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command: 'rm -rf build' } }))
    expect(result.hookType).not.toBe('deny')
  })

  it('the Copilot CLI preToolUse payload denies a build folder and then the home folder', async () => {
    expect(await copilotDenies('rm -rf build ~')).toBe(true)
    expect(await copilotDenies('Remove-Item -Recurse -Force build, $HOME')).toBe(true)
  })

  it('the Copilot CLI preToolUse payload allows a build folder alone', async () => {
    expect(await copilotDenies('rm -rf build')).toBe(false)
  })

  it('counts work that grows no faster than the line on a long run of operands', () => {
    const work = (n: number): number => shellScanWork('rm -rf ' + 'a '.repeat(n) + '~')
    const small = work(2000)
    const large = work(4000)
    expect(small).toBeGreaterThan(2000)
    expect(large).toBeLessThanOrEqual(small * 2 + 50)
    expect(findShellSafetyViolation('rm -rf ' + 'a '.repeat(4000) + '~')?.rule).toBe('root-recursive-delete')
    const quotes = (n: number): number => shellScanWork('rm -rf ' + '"'.repeat(n))
    expect(quotes(8000)).toBeLessThanOrEqual(quotes(4000) * 2 + 50)
  })
})
