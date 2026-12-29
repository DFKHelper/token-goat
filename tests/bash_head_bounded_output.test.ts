// Provenance: HAND-DERIVED row arithmetic; payload per bash_compress_rewrite.test.ts; AWS docs example key.
import * as fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

const _testConfigPath = tempConfigPath('tg-head-bounded-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import type { HookEvent } from '../src/hook_registry.js'
import { runAdapter } from '../src/hook_adapters.js'
import { relayInProcess } from '../src/relay.js'
import { headBoundedPipelineLines } from '../src/hooks_bash_commands.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { invalidateConfigCache } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

// Row i starts with its own number, so no two rows are equal and consecutive dedupe keeps every one.
function rows(count: number, width: number, secretRow = -1): string {
  return Array.from({ length: count }, (_, i) => {
    const filler = i === secretRow ? 'AKIAIOSFODNN7EXAMPLE' : String.fromCharCode(97 + (i % 26)).repeat(width)
    return `row ${String(i).padStart(4, '0')} ${filler}`
  }).join('\n')
}

const TEN_KB = rows(110, 80) // about 9.9 KB: over the generic 2000-token (about 7 KB) cap
const EIGHTY_KB = rows(110, 720) // about 80 KB: over the 64 KB byte cap

function postEvent(command: string, output: string): HookEvent {
  return makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Bash',
    toolInput: { command },
    sessionId: 's',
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

const ORIG_HARNESS = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

describe.each([
  ['claude_code', delivered],
  ['copilot_cli', deliveredCopilot],
] as const)('head-bounded Bash output (%s payload)', (harness, deliver) => {
  beforeEach(() => {
    clearModuleCaches()
    try {
      fs.unlinkSync(_testConfigPath)
    } catch {
      // no file: defaults apply (max_lines 1000, byte cap 64 KB)
    }
    delete process.env['TOKEN_GOAT_BASH_COMPRESS']
    // Copilot CLI relays with this harness marker (src/hook_adapters.ts sets it).
    if (harness === 'copilot_cli') process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    else delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    invalidateConfigCache()
  })

  afterEach(() => {
    if (ORIG_HARNESS === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = ORIG_HARNESS
    invalidateConfigCache()
  })

  it('passes a 110-line body under `| head -n 110` whole: no rewrite, so the raw output stands', async () => {
    expect(await deliver('some-cmd | head -n 110', TEN_KB)).toBeUndefined()
    // Positive control: the same body unbounded is elided, so the undefined above is a live pass, not a dead handler.
    expect(await deliver('some-cmd | sort', TEN_KB)).toContain('elided by token-goat')
  })

  it('still elides the same body when the pipeline does not bound it', async () => {
    const text = (await deliver('some-cmd | sort', TEN_KB)) ?? ''
    expect(text).toContain('elided by token-goat')
    expect(text).toMatch(/token-goat bash-output \S+ --full/)
  })

  it('still caps the same body under `| head -n 5000`, above max_lines', async () => {
    expect((await deliver('some-cmd | head -n 5000', TEN_KB)) ?? '').toContain('elided by token-goat')
  })

  it('still applies the 64 KB byte cap under `| head -n 110`', async () => {
    const text = (await deliver('some-cmd | head -n 110', EIGHTY_KB)) ?? ''
    expect(text).toContain('token-goat')
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(64 * 1024 + 2048)
  })

  it('redacts a secret inside a head-bounded body and keeps the rows around it', async () => {
    const text = (await deliver('some-cmd | head -n 110', rows(110, 80, 50))) ?? ''
    expect(text).toContain('row 0050')
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })

  it('passes a 300-line body under `| head -n 300` whole, past the 200-line balanced profile cap', async () => {
    expect(await deliver('some-cmd | head -n 300', rows(300, 80))).toBeUndefined()
    // Positive control: the same 300-line body unbounded is elided, so the undefined above is a live pass.
    expect(await deliver('some-cmd | sort', rows(300, 80))).toContain('elided by token-goat')
  })

  it('passes a 1000-line body under `| head -n 1000` whole, at the limit', async () => {
    expect(await deliver('some-cmd | head -n 1000', rows(1000, 20))).toBeUndefined()
    // Positive control: the same 1000-line body unbounded is elided, so the undefined above is a live pass.
    expect(await deliver('some-cmd | sort', rows(1000, 20))).toContain('elided by token-goat')
  })

  it('prints no uncompressed-size hint for a 110-line body that passes whole', async () => {
    // The size hint rides the context channel, which deliver() does not read, so the check goes straight to the handler.
    const out = await postBashHandler(postEvent('some-cmd | head -n 110', TEN_KB))
    expect(JSON.stringify(out ?? null)).not.toContain('uncompressed')
  })

  it('still elides when a quoted producer defeats the bounded match', async () => {
    expect((await deliver('echo "rows" | head -n 110', TEN_KB)) ?? '').toContain('elided by token-goat')
  })

  it('passes a quoted grep or rg search bounded by head whole, and still caps its bytes and redacts', async () => {
    expect(await deliver('grep -rn "row" src | head -n 110', TEN_KB)).toBeUndefined()
    expect(await deliver("rg 'a|b' src | head -n 110", TEN_KB)).toBeUndefined()
    // Positive control: the same body from a producer that is not grep or rg is still elided.
    expect((await deliver('echo "row" | head -n 110', TEN_KB)) ?? '').toContain('elided by token-goat')
    const capped = (await deliver('grep "row" src | head -n 110', EIGHTY_KB)) ?? ''
    expect(capped).toContain('token-goat')
    expect(Buffer.byteLength(capped, 'utf8')).toBeLessThan(64 * 1024 + 2048)
    const text = (await deliver('grep "row" src | head -n 110', rows(110, 80, 50))) ?? ''
    expect(text).toContain('row 0050')
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })

  it('strips terminal escapes from a head-bounded body that also holds a secret', async () => {
    const text = (await deliver('some-cmd | head -n 110', `\x1b[31mred\x1b[0m\n${rows(109, 80, 50)}`)) ?? ''
    expect(text).toContain('red')
    expect(text).not.toContain('\u001b[')
    expect(text).toContain('row 0050')
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })

  it('still elides when head is not the last stage', async () => {
    expect((await deliver('some-cmd | head -n 110 | sort', TEN_KB)) ?? '').toContain('elided by token-goat')
  })
})

describe('headBoundedPipelineLines', () => {
  it('accepts a line count written right after -n, and refuses shapes that hide output', () => {
    expect(headBoundedPipelineLines('some-cmd | head -50')).toBe(50)
    expect(headBoundedPipelineLines('some-cmd | head -n50')).toBe(50)
    expect(headBoundedPipelineLines('some-cmd | head -c 100')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd | head -n 5; cat big')).toBeNull()
    expect(headBoundedPipelineLines('cat a && cat b | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd | head -n 5 > out.txt')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd | head -n 5 &')).toBeNull()
  })

  it('reads N from a plain final head stage in every spelling', () => {
    expect(headBoundedPipelineLines('some-cmd | head -n 110')).toBe(110)
    expect(headBoundedPipelineLines('some-cmd | head -20')).toBe(20)
    expect(headBoundedPipelineLines('some-cmd | head --lines=50')).toBe(50)
    expect(headBoundedPipelineLines('some-cmd 2>&1 | head -n 300')).toBe(300)
  })

  it('reads the 1000-line limit and refuses one line past it', () => {
    expect(headBoundedPipelineLines('some-cmd | head -n 1000')).toBe(1000)
    expect(headBoundedPipelineLines('some-cmd | head -n 2000')).toBeNull()
  })

  it('fails closed on a quoted or substituted producer', () => {
    expect(headBoundedPipelineLines('echo "a" | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines("echo 'a' | head -n 5")).toBeNull()
    expect(headBoundedPipelineLines('echo $(date) | head -n 5')).toBeNull()
  })

  // HAND-DERIVED: shell quoting rules (a pipe inside a closed quote is part of the pattern); no captured payload.
  it('reads a closed quote around a grep or rg pattern as part of one producer, a pipe inside it included', () => {
    expect(headBoundedPipelineLines('grep "foo" src | head -n 100')).toBe(100)
    expect(headBoundedPipelineLines("rg 'foo' src | head -n 100")).toBe(100)
    expect(headBoundedPipelineLines("grep -rn 'a|b' src 2>&1 | head -20")).toBe(20)
    expect(headBoundedPipelineLines('rg "a;b" | head --lines=50')).toBe(50)
    expect(headBoundedPipelineLines('grep -e "x" -e \'y\' src | head -n 1000')).toBe(1000)
    expect(headBoundedPipelineLines('grep "x" src | head -n 2000')).toBeNull()
  })

  it('still refuses a quoted producer that holds a substitution, an open quote or another tool', () => {
    expect(headBoundedPipelineLines('grep "$(date)" src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "$HOME" src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "`date`" src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "a\\b" src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "open src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines("grep 'open src | head -n 5")).toBeNull()
    expect(headBoundedPipelineLines('echo "a" | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('ack "a" src | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "a" src $(pwd) | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "a" src; cat big | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "a" src | sort | head -n 5')).toBeNull()
    expect(headBoundedPipelineLines('grep "a" src | head -n "5"')).toBeNull()
    expect(headBoundedPipelineLines('grep "a" src | head -n 5 | sort')).toBeNull()
  })

  it('needs head as the last stage, with a line count of at least 1', () => {
    expect(headBoundedPipelineLines('some-cmd | head -n 5 | sort')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd | head -c 5')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd | head -n 0')).toBeNull()
    expect(headBoundedPipelineLines('some-cmd')).toBeNull()
  })
})
