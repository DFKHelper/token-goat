/** pi and openclaw pass on that a tool call failed, and qwen and kimi wire PostToolUseFailure. The hook library is a recording fake: the bridge's own wire output is under test. Fixture provenance: HAND-DERIVED. The pi text "Command exited with code N" is the brief's wording of the host; openclaw `details.exitCode` is unverified against a live OpenClaw. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'

import { OPENCLAW_PLUGIN_SCRIPT } from '../../src/bridges/openclaw.js'
import { PI_EXTENSION_SCRIPT } from '../../src/bridges/pi.js'
import { expandShortPath } from '../../src/paths.js'

type Call = { event: string; payload: Record<string, unknown> }
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function fixture(): { dir: string; calls: Call[] } {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-failed-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const key = `__failedCalls_${Math.random().toString(36).slice(2)}`
  const calls: Call[] = []
  ;(globalThis as Record<string, unknown>)[key] = { calls }
  mkdirSync(join(dir, 'bin'))
  const entryPath = join(dir, 'bin', 'token-goat.mjs')
  writeFileSync(entryPath, '', 'utf8')
  writeFileSync(join(dir, 'bin', 'token-goat-hook.mjs'), `export async function relayInProcess(event, payload) { globalThis[${JSON.stringify(key)}].calls.push({ event, payload }); return '' }\n`, 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath }), 'utf8')
  return { dir, calls }
}

async function loadPi(): Promise<{ handlers: Record<string, Handler>; calls: Call[] }> {
  const { dir, calls } = fixture()
  const extPath = join(dir, 'extension.mjs')
  writeFileSync(extPath, transformSync(PI_EXTENSION_SCRIPT, { loader: 'ts', format: 'esm' }).code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const mod = (await import(pathToFileURL(extPath).href)) as { default: (pi: unknown) => void }
  mod.default({ on: (n: string, h: Handler) => { handlers[n] = h }, sendMessage: () => undefined })
  return { handlers, calls }
}

async function loadOpenclaw(): Promise<{ handlers: Record<string, Handler>; calls: Call[] }> {
  const { dir, calls } = fixture()
  const stubbed = OPENCLAW_PLUGIN_SCRIPT.replace('import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";', 'function definePluginEntry(cfg) { return cfg }')
  const pluginPath = join(dir, 'plugin.mjs')
  writeFileSync(pluginPath, transformSync(stubbed, { loader: 'ts', format: 'esm' }).code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const mod = (await import(pathToFileURL(pluginPath).href)) as { default: { register: (api: unknown) => void } }
  mod.default.register({ on: (n: string, h: Handler) => { handlers[n] = h } })
  return { handlers, calls }
}

const cwd = tmpdir()
const last = (calls: Call[]): Call => calls[calls.length - 1]!

describe('pi failed calls', () => {
  it('a failed shell call carries the host exit code, else 1', async () => {
    const { handlers, calls } = await loadPi()
    const failed = { toolName: 'bash', input: { command: 'false' }, isError: true }
    await handlers['tool_result']!({ ...failed, content: [{ type: 'text', text: 'boom\n\nCommand exited with code 7' }] }, { cwd })
    expect(last(calls).event).toBe('post_tool_use')
    expect((last(calls).payload['tool_response'] as Record<string, unknown>)['exit_code']).toBe(7)
    await handlers['tool_result']!({ ...failed, content: [{ type: 'text', text: 'boom' }] }, { cwd })
    expect((last(calls).payload['tool_response'] as Record<string, unknown>)['exit_code']).toBe(1)
  })
  it('a failed read goes out as post_tool_use_failure, a good one as post_tool_use', async () => {
    const { handlers, calls } = await loadPi()
    const base = { toolName: 'read', input: { path: join(cwd, 'a.txt') } }
    await handlers['tool_result']!({ ...base, isError: true, content: [{ type: 'text', text: 'ENOENT' }] }, { cwd })
    expect(last(calls).event).toBe('post_tool_use_failure')
    expect(String(last(calls).payload['error'])).toContain('ENOENT')
    await handlers['tool_result']!({ ...base, isError: false, content: [{ type: 'text', text: 'fine' }] }, { cwd })
    expect(last(calls).event).toBe('post_tool_use')
    expect((last(calls).payload['tool_response'] as Record<string, unknown>)['exit_code']).toBeUndefined()
  })
})

describe('openclaw failed calls and web search', () => {
  it('a shell call whose details carry a non-zero exit code sends exit_code', async () => {
    const { handlers, calls } = await loadOpenclaw()
    await handlers['after_tool_call']!({ toolName: 'exec', params: { command: 'x' }, result: { details: { exitCode: 3 } } }, { sessionId: 's1', cwd })
    expect(last(calls).event).toBe('post_tool_use')
    expect((last(calls).payload['tool_response'] as Record<string, unknown>)['exit_code']).toBe(3)
  })
  it('a failed non-shell call sends post_tool_use_failure, a good one post_tool_use', async () => {
    const { handlers, calls } = await loadOpenclaw()
    await handlers['after_tool_call']!({ toolName: 'read', params: { path: 'a' }, error: 'ENOENT' }, { sessionId: 's1', cwd })
    expect(last(calls).event).toBe('post_tool_use_failure')
    await handlers['after_tool_call']!({ toolName: 'read', params: { path: 'a' }, result: { content: 'ok' } }, { sessionId: 's1', cwd })
    expect(last(calls).event).toBe('post_tool_use')
  })
  it('web_search is sent before the call as the WebSearch tool', async () => {
    const { handlers, calls } = await loadOpenclaw()
    await handlers['before_tool_call']!({ toolName: 'web_search', params: { query: 'goat' } }, { sessionId: 's1', cwd })
    expect(last(calls).event).toBe('pre_tool_use')
    expect(last(calls).payload['tool_name']).toBe('WebSearch')
  })
})

describe('qwen and kimi event lists', () => {
  it('both wire PostToolUseFailure', () => {
    for (const f of ['qwen_install.ts', 'kimi_install.ts']) expect(readFileSync(join(__dirname, '..', '..', 'src', 'bridges', f), 'utf8')).toMatch(/PostToolUseFailure: 'post_tool_use_failure'/)
  })
  it('the source maps it to the failure event', () => {
    for (const f of ['qwen_install.ts', 'kimi_install.ts']) {
      expect(readFileSync(join(__dirname, '..', '..', 'src', 'bridges', f), 'utf8')).toMatch(/PostToolUseFailure: 'post_tool_use_failure'/)
    }
  })
})
