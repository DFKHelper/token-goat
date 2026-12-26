import { describe, expect, it } from 'vitest'

import { directExecEntriesInText } from '../src/hook_selftest.js'
import { directHookGate } from '../src/process_util.js'

// CAPTURE: live Copilot CLI 1.0.129 probe: VS Code reads bash/powershell and ignores exec.
const SCRIPT = '/opt/token-goat/token-goat-shim.cjs'

function fileWith(entry: Record<string, unknown>): string {
  return JSON.stringify({ hooks: { preToolUse: [{ type: 'command', timeoutSec: 60, ...entry }] } })
}

function gate(): { exec: string; args: string[] } {
  const built = directHookGate(process.execPath, [SCRIPT, 'preToolUse'], 'program-and-shim')
  if (built === undefined) throw new Error('the gate refused a plain program path')
  return built
}

describe('the direct exec self-test reads each entry in the form its owner host reads', () => {
  it('accepts a gate when only Copilot CLI reads the file', () => {
    const built = gate()
    expect(directExecEntriesInText(fileWith(built), new Set(['copilot']))).toEqual([
      { event: 'preToolUse', exec: built.exec, args: built.args },
    ])
  })

  it('refuses a bare exec entry, which a missing program would turn into a denied tool call', () => {
    const bare = { exec: process.execPath, args: [SCRIPT, 'preToolUse'] }
    expect(() => directExecEntriesInText(fileWith(bare), new Set(['copilot']))).toThrow(/runs .* directly, not through the gate/)
  })

  it('refuses a gate when VS Code also reads the file, because VS Code ignores exec', () => {
    expect(() => directExecEntriesInText(fileWith(gate()), new Set(['copilot', 'vscode']))).toThrow(/VS Code ignores exec/)
  })

  it('accepts the shell pair when VS Code also reads the file', () => {
    expect(directExecEntriesInText(fileWith({ bash: 'true', powershell: 'true' }), new Set(['copilot', 'vscode']))).toEqual([])
  })
})
