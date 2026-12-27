// Provenance: HAND-DERIVED row arithmetic (rows() below); payload shapes FORMAT-DERIVED from src/hook_adapters.ts as in bash_head_bounded_output.test.ts. A recall id names a stored copy only when the store wrote it. Above bash_compress.cache_max_bytes_per_output the copy is refused, so no text may name its id, and the output goes out as it came.
import * as fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-unstored-copy-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})
// A passthrough spy: the real recordStat runs, and the test can see which kinds the hook booked.
vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, recordStat: vi.fn(original['recordStat'] as (...args: unknown[]) => unknown) }
})

import type { HookEvent } from '../src/hook_registry.js'
import { runAdapter } from '../src/hook_adapters.js'
import { relayInProcess } from '../src/relay.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { storeBashOutput } from '../src/bash_output_cache.js'
import { recordStat } from '../src/stats.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Row i starts with its own number, so no two rows are equal and consecutive dedupe keeps every one.
function rows(count: number, width: number): string {
  return Array.from({ length: count }, (_, i) => `row ${String(i).padStart(4, '0')} ${String.fromCharCode(97 + (i % 26)).repeat(width)}`).join('\n')
}

const BODY = rows(300, 80)
const RECALL_ID = /bash-output\s+\S+/

/** The text a hook result carries to the model, whichever channel it used: a context note or a rewritten output. */
function hintText(out: { hookType: string; context?: string; updatedOutput?: string }): string {
  return (out.hookType === 'context' ? out.context : out.updatedOutput) ?? ''
}

function postEvent(command: string, output: string, sessionId = 's'): HookEvent {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId,
    raw: { tool_name: 'Bash', tool_input: { command }, tool_response: output },
  })
}

/** The text the harness receives in place of the output, or undefined when the hook returned no rewrite. */
async function delivered(command: string, output: string): Promise<string | undefined> {
  const out = await postBashHandler(postEvent(command, output))
  return out?.hookType === 'rewriteOutput' ? out.updatedOutput : undefined
}

/** The same call through the Copilot CLI adapter: its toolResult in, its modifiedResult out. */
async function deliveredCopilot(command: string, output: string): Promise<string | undefined> {
  // Provenance: FORMAT-DERIVED from src/hook_adapters.ts (copilotCli input and modifiedResult.textResultForLlm output); not a captured Copilot payload.
  const input = JSON.stringify({
    toolName: 'bash',
    toolArgs: JSON.stringify({ command }),
    toolResult: { resultType: 'success', textResultForLlm: output },
    cwd: process.cwd(),
  })
  // clearModuleCaches() in beforeEach empties the hook registry, so the relay needs its Bash handler registered again.
  const { registerHook } = await import('../src/hook_registry.js')
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  const result = await runAdapter(
    'copilot_cli',
    { event: 'postToolUse', input },
    { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) },
  )
  if (result.stdout.trim() === '') return undefined
  const modified = (JSON.parse(result.stdout) as { modifiedResult?: { textResultForLlm?: unknown } }).modifiedResult
  return typeof modified?.textResultForLlm === 'string' ? modified.textResultForLlm : undefined
}

function setPerOutputCap(bytes: number | null): void {
  const cfg = defaultConfig()
  if (bytes !== null) cfg.bash_compress.cache_max_bytes_per_output = bytes
  saveConfig(cfg)
  invalidateConfigCache()
}

const ORIG_HARNESS = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

describe('a refused full copy is never named by a recall id', () => {
  beforeEach(() => {
    clearModuleCaches()
    delete process.env['TOKEN_GOAT_BASH_COMPRESS']
    setPerOutputCap(1024)
  })

  afterEach(() => {
    if (ORIG_HARNESS === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = ORIG_HARNESS
    try {
      fs.unlinkSync(_testConfigPath)
    } catch {
      // no file: defaults apply
    }
    invalidateConfigCache()
  })

  it('storeBashOutput resolves to null when the cap refuses the copy, and to an id when it stores it', async () => {
    expect(await storeBashOutput('some-cmd | sort', BODY, 0, null)).toBeNull()
    // Positive control: a copy under the cap is stored, so the null above is the refusal and not a dead store.
    expect(await storeBashOutput('some-cmd | sort', 'short body', 0, null)).toEqual(expect.any(String))
  })

  // Provenance: HAND-DERIVED. The command and body are built here; the hint is read off the hook's own context field, not a captured payload.
  it('a refused copy books no session_hint and leaves the hint unmarked, so a later run with a working store gets it', async () => {
    // Piped through tail, as bash_large_hint_floor.test.ts does: the generic filter caps unpiped output near 8 KB, which is the hint floor, so only a piped run reaches the hint.
    const command = 'cargo build 2>&1 | tail -n 901'
    // A session of its own: a hint marked by an earlier run of this file must not read as this run's.
    const session = `refused-${Math.random().toString(36).slice(2)}`
    vi.mocked(recordStat).mockClear()
    // Three hundred distinct build lines, over the 8 KB hint floor, with nothing the generic filter finds worth folding, so the run reaches the uncompressed-output hint (the body bash_large_hint_floor.test.ts uses).
    const line = Array.from({ length: 300 }, (_, i) => `   Compiling writer-part${i} v0.1.0`).join('\n')
    const refused = await postBashHandler(postEvent(command, line, session))
    expect(hintText(refused)).not.toContain('[tg] Output was')
    expect(vi.mocked(recordStat).mock.calls.filter((c) => c[0] === 'session_hint')).toEqual([])
    setPerOutputCap(null)
    const stored = await postBashHandler(postEvent(command, line, session))
    expect(hintText(stored)).toContain('[tg] Output was')
  })

  describe.each([
    ['claude_code', delivered, undefined],
    ['copilot_cli', deliveredCopilot, 'copilot_cli'],
  ] as const)('%s payload', (_harness, deliver, harnessOverride) => {
    beforeEach(() => {
      if (harnessOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
      else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = harnessOverride
    })

    it('names no recall id and keeps a middle row when the copy is refused', async () => {
      const text = (await deliver('some-cmd | sort', BODY)) ?? BODY
      expect(text).not.toMatch(RECALL_ID)
      expect(text).toContain('row 0150 ')
    })

    it('positive control: with the default cap the same output is rewritten and names its id', async () => {
      setPerOutputCap(null)
      const text = (await deliver('some-cmd | sort', BODY)) ?? ''
      expect(text).toMatch(RECALL_ID)
    })
  })
})
