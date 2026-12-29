// A PowerShell script that reads a file and writes the same path back is an in-place edit, which a denial cannot turn into anything but the same script run from a file. The write guard knew only the .NET `WriteAll*` methods, so `$t=[IO.File]::ReadAllText('src/a.ts'); $t.Replace('a','b') | Set-Content src/a.ts` was denied with `token-goat outline` offered in place of an edit. Commands are HAND-DERIVED from PowerShell's documented Set-Content, Add-Content, Out-File and Tee-Object parameters (-Path and -LiteralPath, -FilePath for Out-File, positional first) and redirect operators; the denial text is the CAPTURE quoted at tests/hooks_bash.test.ts for the shipped 2.9.25 binary; the Copilot CLI payload is FORMAT-DERIVED from src/hook_adapters.ts (toolName, toolArgs, cwd), not a captured Copilot payload.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import type { HookOutput } from '../src/types.js'
import { makeHookEvent } from './helpers/hook-event.js'

const ORIG_HARNESS = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateConfigCache()
  if (ORIG_HARNESS === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = ORIG_HARNESS
  clearModuleCaches()
})

const READ = "$t=[IO.File]::ReadAllText('src/a.ts'); "

type Host = 'claude_code' | 'copilot_cli'

/** True when the pre hook stepped in on the command's ReadAllText. */
async function intercepted(host: Host, command: string): Promise<boolean> {
  if (host === 'claude_code') {
    const out = preBashHandler(makeHookEvent({ toolName: 'PowerShell', toolInput: { command }, sessionId: 'w469-ps-write', agentId: undefined, raw: { tool_name: 'PowerShell', tool_input: { command } } }))
    if (out.hookType === 'deny') return true
    return out.hookType === 'rewriteInput' || out.hookType === 'context'
  }
  // Copilot CLI ships no shell rewrite, so with shortening on its pre hook passes a read and the post hook caps the result (src/hooks_bash.ts::copilotResultIsCompressedAfterRun): the refusal is what shows the hook stepped in, so shortening is off here. Its preToolUse answer cannot carry a hint, so the handler's own output, reached through the adapter's event, is what is judged.
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
  let seen: HookOutput | undefined
  registerHook('pre_tool_use', (event) => {
    seen = preBashHandler(event)
    return seen
  }, { toolName: 'Bash' })
  const input = JSON.stringify({ sessionId: 'w469-ps-write-copilot', toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: process.cwd() })
  await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
  return seen?.hookType === 'deny' || seen?.hookType === 'rewriteInput' || seen?.hookType === 'context'
}

describe.each(['claude_code', 'copilot_cli'] as const)('a PowerShell read written back to the same path is an edit, not a read into context (%s)', (host) => {
  it.each([
    ['Set-Content positional', READ + "$t.Replace('a','b') | Set-Content src/a.ts"],
    ['Set-Content -Path', READ + "$t.Replace('a','b') | Set-Content -Path src/a.ts"],
    ['Set-Content -LiteralPath, quoted', READ + "$t.Replace('a','b') | Set-Content -LiteralPath 'src/a.ts'"],
    ['Set-Content -Value first', READ + "Set-Content -Value $t.Replace('a','b') -Path src/a.ts"],
    ['Out-File positional, dotted', READ + "$t.Replace('a','b') | Out-File ./src/a.ts"],
    ['Out-File -FilePath', READ + "$t.Replace('a','b') | Out-File -FilePath src/a.ts -Encoding utf8"],
    ['Add-Content', READ + "Add-Content src/a.ts 'x'"],
    ['Tee-Object', READ + "$t.Replace('a','b') | Tee-Object src/a.ts"],
    ['redirect', READ + "$t.Replace('a','b') > src/a.ts"],
    ['append redirect', READ + "'x' >> src/a.ts"],
  ])('%s: not intercepted', async (_name, command) => {
    expect(await intercepted(host, command)).toBe(false)
  })

  // 9568f21e7 stopped judging a read that an operator outside the quotes follows, so every row above is left alone for that reason before the write-back guard runs. These keep the read the last word of the line, which is the only shape where the guard decides: the read is an argument of the write.
  it.each([
    ['Set-Content positional', "Set-Content src/a.ts ([IO.File]::ReadAllText('src/a.ts').Replace('a','b'))"],
    ['Set-Content -Path', "Set-Content -Path src/a.ts -Value ([IO.File]::ReadAllText('src/a.ts').Replace('a','b'))"],
    ['Set-Content -LiteralPath, quoted', "Set-Content -LiteralPath 'src/a.ts' ([IO.File]::ReadAllText('src/a.ts'))"],
    ['Set-Content -Value first', "Set-Content -Value ([IO.File]::ReadAllText('src/a.ts').Replace('a','b')) -Path src/a.ts"],
    ['Out-File -FilePath', "Out-File -InputObject ([IO.File]::ReadAllText('src/a.ts')) -FilePath src/a.ts -Encoding utf8"],
    ['Add-Content', "Add-Content src/a.ts -Value ([IO.File]::ReadAllText('src/a.ts'))"],
    ['Tee-Object', "Tee-Object -InputObject ([IO.File]::ReadAllText('src/a.ts')) -FilePath src/a.ts"],
  ])('read as the argument of the write, %s: not intercepted', async (_name, command) => {
    expect(await intercepted(host, command)).toBe(false)
  })
})

describe.each(['claude_code', 'copilot_cli'] as const)('the same shapes that do not write the read path stay intercepted (%s)', (host) => {
  it.each([
    ['a pure read', "[IO.File]::ReadAllText('src/a.ts')"],
    ['written to another file', "Set-Content src/b.ts ([IO.File]::ReadAllText('src/a.ts').Replace('a','b'))"],
    ['appended to another file', "Add-Content src/b.ts -Value ([IO.File]::ReadAllText('src/a.ts'))"],
    ['read text to the screen', "Write-Output ([IO.File]::ReadAllText('src/a.ts'))"],
    ['a variable as the target', "Set-Content $p ([IO.File]::ReadAllText('src/a.ts'))"],
    ['the path only as a value', "Set-Content src/b.ts -Value ([IO.File]::ReadAllText('src/a.ts') + 'src/a.ts')"],
    ['a stderr redirect', "[IO.File]::ReadAllText('src/a.ts') 2>&1"],
  ])('%s: still intercepted', async (_name, command) => {
    expect(await intercepted(host, command)).toBe(true)
  })
})
