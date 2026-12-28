/** pi and openclaw pass on that a tool call failed, and qwen and kimi wire PostToolUseFailure. The hook library is a recording fake: the bridge's own wire output is under test. Fixture provenance: HAND-DERIVED. The pi text "Command exited with code N" is the brief's wording of the host; openclaw `details.exitCode` is unverified against a live OpenClaw. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { OPENCLAW_PLUGIN_SCRIPT } from '../../src/bridges/openclaw.js'
import { PI_EXTENSION_SCRIPT } from '../../src/bridges/pi.js'
import { expandShortPath } from '../../src/paths.js'
import { relayInProcess } from '../../src/relay.js'

type Call = { event: string; payload: Record<string, unknown> }
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

// With real set, the fake hook library passes each call on to the shipped relay (src/relay.ts) and hands back its answer; the recording stays.
function fixture(real = false): { dir: string; calls: Call[] } {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-failed-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const key = `__failedCalls_${Math.random().toString(36).slice(2)}`
  const calls: Call[] = []
  ;(globalThis as Record<string, unknown>)[key] = { calls, relay: relayInProcess }
  mkdirSync(join(dir, 'bin'))
  const entryPath = join(dir, 'bin', 'token-goat.mjs')
  writeFileSync(entryPath, '', 'utf8')
  const answer = real ? `return s.relay(event, payload, ...rest)` : `return ''`
  writeFileSync(join(dir, 'bin', 'token-goat-hook.mjs'), `export async function relayInProcess(event, payload, ...rest) { const s = globalThis[${JSON.stringify(key)}]; s.calls.push({ event, payload }); ${answer} }\n`, 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath }), 'utf8')
  return { dir, calls }
}

async function loadPi(real = false): Promise<{ handlers: Record<string, Handler>; calls: Call[] }> {
  const { dir, calls } = fixture(real)
  const extPath = join(dir, 'extension.mjs')
  writeFileSync(extPath, transformSync(PI_EXTENSION_SCRIPT, { loader: 'ts', format: 'esm' }).code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const mod = (await import(pathToFileURL(extPath).href)) as { default: (pi: unknown) => void }
  mod.default({ on: (n: string, h: Handler) => { handlers[n] = h }, sendMessage: () => undefined })
  return { handlers, calls }
}

async function loadOpenclaw(real = false): Promise<{ handlers: Record<string, Handler>; calls: Call[] }> {
  const { dir, calls } = fixture(real)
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

// Two calls in a row through the shipped hook handlers and one scratch data folder (tests/setup/isolate-home.ts). Fixture provenance: HAND-DERIVED; the deny itself is the one tests/curl_redownload_deny_quotes_path.test.ts reads.
const DOWNLOAD = 'curl -fsS -o out.json https://example.invalid/data.json'
let project: string
beforeEach(() => {
  project = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-failed-proj-')).replace(/\\/g, '/'))
  tempDirs.push(project)
  writeFileSync(join(project, 'out.json'), JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `row ${i}` })) }))
  writeFileSync(join(project, 'big.txt'), Array.from({ length: 120 }, (_, i) => `line ${i} of a file long enough to be worth a second read`).join('\n'))
})
const uniq = (): string => `s-${process.pid}-${Math.random().toString(36).slice(2)}`
const blocked = (r: unknown): boolean => Boolean(r && typeof r === 'object' && (r as Record<string, unknown>)['block'] === true)
const piFile = (sid: string): string => `/home/u/.pi/agent/sessions/--p--/2026-12-28T10-00-00-000Z_${sid}.jsonl`

describe('pi through the real hooks', () => {
  async function piSession(): Promise<{ call: (n: string, e: unknown) => Promise<unknown> }> {
    const { handlers } = await loadPi(true)
    const file = piFile(uniq())
    const ctx = { cwd: project, sessionManager: { getSessionFile: () => file } }
    await handlers['session_start']!({}, ctx)
    return { call: async (n, e) => handlers[n]!(e, ctx) }
  }
  // A fresh call object each time: the bridge rewrites input in place, and the model re-issues the original command, not the rewrite.
  const bash = (): { toolName: string; input: { command: string } } => ({ toolName: 'bash', input: { command: DOWNLOAD } })
  it('a failed download is not booked, so the same download goes through', async () => {
    const { call } = await piSession()
    const first = bash()
    expect(blocked(await call('tool_call', first))).toBe(false)
    await call('tool_result', { ...first, isError: true, content: [{ type: 'text', text: 'curl: (22) The requested URL returned error: 404\n\nCommand exited with code 22' }] })
    expect(blocked(await call('tool_call', bash()))).toBe(false)
  })
  it('a good download is booked, so the same download again is denied', async () => {
    const { call } = await piSession()
    const first = bash()
    await call('tool_call', first)
    await call('tool_result', { ...first, isError: false, content: [{ type: 'text', text: '' }] })
    expect(blocked(await call('tool_call', bash()))).toBe(true)
  })
  it('a failed read is not booked, so the same read goes through; a good read is, and is answered', async () => {
    const failed = await piSession()
    const read = { toolName: 'read', input: { path: join(project, 'big.txt') } }
    await failed.call('tool_call', read)
    await failed.call('tool_result', { ...read, isError: true, content: [{ type: 'text', text: 'EIO' }] })
    expect(blocked(await failed.call('tool_call', read))).toBe(false)
    const good = await piSession()
    await good.call('tool_call', read)
    await good.call('tool_result', { ...read, isError: false, content: [{ type: 'text', text: 'line 0' }] })
    expect(blocked(await good.call('tool_call', read))).toBe(true)
  })
})

describe('openclaw through the real hooks', () => {
  async function ocSession(): Promise<{ call: (n: string, e: unknown) => Promise<unknown> }> {
    const { handlers } = await loadOpenclaw(true)
    const ctx = { sessionId: uniq(), cwd: project, workspaceDir: project }
    return { call: async (n, e) => handlers[n]!(e, ctx) }
  }
  const exec = (): { toolName: string; params: { command: string } } => ({ toolName: 'exec', params: { command: DOWNLOAD } })
  it('a failed download is not booked, so the same download goes through', async () => {
    const { call } = await ocSession()
    const first = exec()
    expect(blocked(await call('before_tool_call', first))).toBe(false)
    await call('after_tool_call', { ...first, result: { details: { exitCode: 22 } } })
    expect(blocked(await call('before_tool_call', exec()))).toBe(false)
  })
  it('a good download is booked, so the same download again is denied', async () => {
    const { call } = await ocSession()
    const first = exec()
    await call('before_tool_call', first)
    await call('after_tool_call', { ...first, result: { details: { exitCode: 0 } } })
    expect(blocked(await call('before_tool_call', exec()))).toBe(true)
  })
  it('a failed read is not booked, so the same read goes through', async () => {
    const { call } = await ocSession()
    const read = { toolName: 'read', params: { path: join(project, 'big.txt') } }
    await call('before_tool_call', read)
    await call('after_tool_call', { ...read, error: 'EIO' })
    expect(blocked(await call('before_tool_call', read))).toBe(false)
  })
  it('the same web search twice in one session is answered the second time', async () => {
    const { call } = await ocSession()
    const search = { toolName: 'web_search', params: { query: 'token goat repeat search' } }
    expect(blocked(await call('before_tool_call', search))).toBe(false)
    await call('after_tool_call', { ...search, result: { content: [{ type: 'text', text: 'results' }] } })
    const second = await call('before_tool_call', search)
    expect(second, 'the repeat gets an answer from the hook').toBeTruthy()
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
