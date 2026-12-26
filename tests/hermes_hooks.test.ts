import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { HERMES_HOOK_SCRIPT } from '../src/bridges/hermes.js'
import { hermesPromptInput } from '../src/bridges/hermes_hooks.js'
import { runAdapter } from '../src/hook_adapters.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { relayInProcess } from '../src/relay.js'

// Provenance: every fixture under tests/fixtures/hermes is a CAPTURE from the Hermes v0.23.5 probe (rows in tests/fixtures/PROVENANCE.tsv).
function capture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/hermes/${name}.json`, import.meta.url)), 'utf8')
}

function relayReturning(reply: string) {
  const relayed: Array<{ event: string; payload: unknown }> = []
  const io = {
    early: () => 0,
    relay: async (event: string, payload: unknown) => {
      relayed.push({ event, payload })
      return reply
    },
  }
  return { io, relayed }
}

const DENY_REASON = 'TGPROBE_DENY_MESSAGE_9001: read_file refused by the herm3 probe hook'

describe('Hermes payload mapping on the CAPTURE fixtures', () => {
  it('read_file path becomes a Read with file_path', () => {
    const out = normalizePayload(JSON.parse(capture('pre_tool_call-1')), 'hermes')
    expect(out['tool_name']).toBe('Read')
    expect(out['tool_input']).toEqual({ file_path: 'C:/tgwt/hermes_probe/scratch/probe.txt' })
    expect(out['_tg_harness']).toBe('hermes')
  })

  it('terminal command becomes a Bash command', () => {
    const out = normalizePayload(JSON.parse(capture('pre_tool_call-2')), 'hermes')
    expect(out['tool_name']).toBe('Bash')
    expect(out['tool_input']).toEqual({ command: 'echo hello-terminal' })
  })

  it('pre_llm_call carries the user message as prompt, and other input is unchanged', () => {
    const out = JSON.parse(hermesPromptInput(capture('pre_llm_call-4')))
    expect(out['prompt']).toBe(
      'Use read_file on C:/tgwt/hermes_probe/scratch/probe.txt. If the tool refuses, quote the refusal text exactly. Reply in one sentence.',
    )
    expect(hermesPromptInput(capture('pre_tool_call-1'))).toBe(capture('pre_tool_call-1'))
  })

  it('patch becomes an Edit with file_path, old_string, new_string and replace_all', () => {
    const out = normalizePayload(JSON.parse(capture('pre_tool_call-3')), 'hermes')
    expect(out['tool_name']).toBe('Edit')
    expect(out['tool_input']).toEqual({
      file_path: 'C:/tgwt/hermes_probe/scratch/probe.txt',
      old_string: 'alpha',
      new_string: 'beta',
      replace_all: false,
    })
  })
})

describe('Hermes mapping rows without a CAPTURE (HAND-DERIVED from findings.md tool schemas)', () => {
  it('search_files file_glob becomes glob', () => {
    const out = normalizePayload({ tool_name: 'search_files', tool_input: { pattern: 'x', path: 'src', file_glob: '*.ts' } }, 'hermes')
    expect(out['tool_name']).toBe('Grep')
    expect(out['tool_input']).toEqual({ pattern: 'x', path: 'src', glob: '*.ts' })
  })

  it('web_extract keeps at most five urls and sends no url for a multi-URL call', () => {
    const urls = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const out = normalizePayload({ tool_name: 'web_extract', tool_input: { urls } }, 'hermes')
    expect(out['tool_name']).toBe('WebFetch')
    expect(out['tool_input']).toEqual({ urls: urls.slice(0, 5) })
  })

  it('web_extract with one URL also sends it as url, so the single-page cache keys on it', () => {
    const out = normalizePayload({ tool_name: 'web_extract', tool_input: { urls: ['a'] } }, 'hermes')
    expect(out['tool_input']).toEqual({ urls: ['a'], url: 'a' })
  })

  it('web_extract with two URLs sends both as urls and no url, which the WebFetch readers key on', () => {
    const out = normalizePayload({ tool_name: 'web_extract', tool_input: { urls: ['a', 'b'] } }, 'hermes')
    expect(out['tool_input']).toEqual({ urls: ['a', 'b'] })
  })

  it('web_extract with no URL sends an empty urls list and no url, so no WebFetch reader finds one', () => {
    const out = normalizePayload({ tool_name: 'web_extract', tool_input: { urls: [] } }, 'hermes')
    expect(out['tool_input']).toEqual({ urls: [] })
  })

  it('write_file path and content become Write file_path and content', () => {
    const out = normalizePayload({ tool_name: 'write_file', tool_input: { path: 'p.txt', content: 'c' } }, 'hermes')
    expect(out['tool_name']).toBe('Write')
    expect(out['tool_input']).toEqual({ file_path: 'p.txt', content: 'c' })
  })
})

describe('Hermes answers through the hook entry', () => {
  it('a deny is exit 2 with the reason as a block JSON line on stdout', async () => {
    const { io } = relayReturning(JSON.stringify({ decision: 'block', reason: DENY_REASON }))
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: JSON.stringify({ action: 'block', message: DENY_REASON }), exit: 2 })
  })

  // Provenance: HAND-DERIVED; the reason is an arbitrary string chosen to carry quotes, a newline and non-ASCII text.
  it('a deny reason with quotes, a newline and non-ASCII stays one stdout JSON line that reads back whole', async () => {
    const reason = 'say "no"\nline two: é 漢'
    const { io } = relayReturning(JSON.stringify({ decision: 'block', reason }))
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out.exit).toBe(2)
    expect(out.stdout).not.toContain('\n')
    expect(JSON.parse(out.stdout)).toEqual({ action: 'block', message: reason })
  })

  it('a permission deny from the hook specific output is also exit 2', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'no' } })
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: JSON.stringify({ action: 'block', message: 'no' }), exit: 2 })
  })

  it('a rewrite becomes the modify directive with Hermes argument names', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'echo REWRITTEN' } } })
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-2'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '{"action":"modify","args":{"command":"echo REWRITTEN"}}', exit: 0 })
  })

  it('a rewrite of a read path returns the Hermes key path', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { updatedInput: { file_path: 'other.txt' } } })
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '{"action":"modify","args":{"path":"other.txt"}}', exit: 0 })
  })

  it('a context hint has no Hermes channel and answers nothing', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'hint' } })
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
  })

  it('an unmapped hermes event name never reaches the relay (the shim maps pre_llm_call to user_prompt_submit)', async () => {
    const { io, relayed } = relayReturning('{}')
    const out = await runAdapter('hermes', { event: 'pre_llm_call', input: capture('pre_llm_call-4'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
    expect(relayed).toHaveLength(0)
  })

  it('a user_prompt_submit context answers {"context": text} for pre_llm_call', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'hint' } })
    const { io, relayed } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'user_prompt_submit', input: capture('pre_llm_call-4'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '{"context":"hint"}', exit: 0 })
    expect(relayed.map((r) => r.event)).toEqual(['user_prompt_submit'])
  })

  it('a blank user_prompt_submit context answers nothing', async () => {
    const reply = JSON.stringify({ hookSpecificOutput: { additionalContext: '  ' } })
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'user_prompt_submit', input: capture('pre_llm_call-4'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
  })

  it('a post_tool_use answers nothing even when the hook returns a deny', async () => {
    const { io } = relayReturning(JSON.stringify({ decision: 'block', reason: DENY_REASON }))
    const out = await runAdapter('hermes', { event: 'post_tool_use', input: capture('post_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
  })

  it('malformed stdin still reaches the relay and fails open', async () => {
    const { io, relayed } = relayReturning('')
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: '{not json', scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
    expect(relayed).toEqual([{ event: 'pre_tool_use', payload: {} }])
  })

  it('a relay that throws fails open with no answer and exit 0', async () => {
    const io = {
      early: () => 0,
      relay: async () => {
        throw new Error('relay down')
      },
    }
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
  })

  it('an unknown event answers nothing', async () => {
    const { io, relayed } = relayReturning('{}')
    const out = await runAdapter('hermes', { event: 'bogus_event', input: '{}', scriptDir: '' }, io)
    expect(out).toEqual({ stdout: '', exit: 0 })
    expect(relayed).toHaveLength(0)
  })
})

describe('Hermes deny answers through the shim', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  // The shim spawns its entry as `<entry> hook <event>`; a fake entry prints the reply the resident server would return.
  function shimRun(reply: string) {
    const dir = mkdtempSync(join(tmpdir(), 'tg hermes shim '))
    dirs.push(dir)
    const shim = join(dir, 'shim.cjs')
    const entry = join(dir, 'entry.cjs')
    writeFileSync(shim, HERMES_HOOK_SCRIPT)
    writeFileSync(entry, `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(reply)}))\n`)
    return spawnSync(process.execPath, [shim, 'pre_tool_call', entry], { input: capture('pre_tool_call-1'), encoding: 'utf8' })
  }

  it('a deny is exit 2 with block JSON on stdout and the plain reason on stderr', () => {
    const run = shimRun(JSON.stringify({ decision: 'block', reason: DENY_REASON }))
    expect(run.error).toBeUndefined()
    expect(run.status).toBe(2)
    expect(JSON.parse(run.stdout)).toEqual({ action: 'block', message: DENY_REASON })
    expect(run.stderr).toBe(DENY_REASON)
  })

  // Provenance: HAND-DERIVED; the same arbitrary reason as the adapter row above, so both copies are compared on one input.
  it('a deny reason with quotes, a newline and non-ASCII matches the resident-server answer byte for byte', async () => {
    const reason = 'say "no"\nline two: é 漢'
    const reply = JSON.stringify({ decision: 'block', reason })
    const run = shimRun(reply)
    expect(run.status).toBe(2)
    expect(run.stdout).not.toContain('\n')
    expect(JSON.parse(run.stdout)).toEqual({ action: 'block', message: reason })
    expect(run.stderr).toBe(reason)
    const { io } = relayReturning(reply)
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: capture('pre_tool_call-1'), scriptDir: '' }, io)
    expect(run.stdout).toBe(out.stdout)
  })

  it('an allow is silent on both streams with exit 0', () => {
    const run = shimRun('{}')
    expect(run.status).toBe(0)
    expect(run.stdout).toBe('')
    expect(run.stderr).toBe('')
  })

  it('a rewrite stays a modify directive on stdout with exit 0 and no stderr', () => {
    const run = shimRun(JSON.stringify({ hookSpecificOutput: { updatedInput: { file_path: 'other.txt' } } }))
    expect(run.status).toBe(0)
    expect(run.stdout).toBe('{"action":"modify","args":{"path":"other.txt"}}')
    expect(run.stderr).toBe('')
  })
})

describe('Hermes terminal root walk through the real relay', () => {
  const savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  afterEach(() => {
    if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
  })

  // Provenance: the payload is the CAPTURE pre_tool_call-2 (a Hermes terminal call) with its command replaced by a root walk; the command is HAND-DERIVED and is only analysed, never run.
  it('a find from the filesystem root reaches Hermes as exit 2 with the refusal as block JSON on stdout', async () => {
    const payload = JSON.parse(capture('pre_tool_call-2')) as Record<string, unknown>
    payload['tool_input'] = { command: 'find / -name x' }
    const io = { early: () => 0, relay: (event: string, body: unknown, wait?: number) => relayInProcess(event, body, wait) }
    const out = await runAdapter('hermes', { event: 'pre_tool_use', input: JSON.stringify(payload), scriptDir: '' }, io)
    expect(out.exit).toBe(2)
    expect(JSON.parse(out.stdout)).toMatchObject({ action: 'block' })
    expect(out.stdout).toMatch(/starts at a filesystem root/)
  })
})
