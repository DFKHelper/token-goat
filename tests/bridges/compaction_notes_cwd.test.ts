/** The pi, opencode and openclaw bridges send pre_compact with the project folder, so the manifest holds that project's notes, and pi hands a hint that has no rewritten output to the model. The hook library is a recording fake that can pass a call on to the shipped relay (src/relay.ts). Fixture provenance: HAND-DERIVED. The note is stored through the product's own setEntry; the payload shapes are the ones the bridges print today, unverified against a captured host run. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { OPENCLAW_PLUGIN_SCRIPT } from '../../src/bridges/openclaw.js'
import { OPENCODE_PLUGIN_SCRIPT } from '../../src/bridges/opencode.js'
import { PI_EXTENSION_SCRIPT } from '../../src/bridges/pi.js'
import { expandShortPath } from '../../src/paths.js'
import { findProject } from '../../src/project.js'
import { setEntry } from '../../src/project_memory.js'
import { preCompactHandler } from '../../src/hooks_compact.js'
import { buildEvent } from '../../src/relay.js'
import { clearModuleCaches } from '../../src/reset.js'

type Call = { event: string; payload: Record<string, unknown> }
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown

const NOTE = 'the build needs the gamma flag before delta runs'
const tempDirs: string[] = []
let projectDir = ''

beforeEach(() => {
  clearModuleCaches()
  projectDir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-compact-cwd-')).replace(/\\/g, '/'))
  tempDirs.push(projectDir)
  writeFileSync(join(projectDir, 'package.json'), '{}')
  setEntry(findProject(projectDir)!.hash, 'build-order', NOTE)
})

afterEach(() => {
  delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  clearModuleCaches()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

// The manifest the shipped pre_compact handler builds for a payload a bridge sent.
function manifestFor(payload: Record<string, unknown>): string {
  return JSON.stringify(preCompactHandler(buildEvent('pre_compact', payload)))
}

// answers: what the fake hook library prints per event.
function hookFixture(answers: Record<string, unknown>): { dir: string; calls: Call[] } {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-compact-fx-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const key = `__compactCwd_${Math.random().toString(36).slice(2)}`
  const calls: Call[] = []
  ;(globalThis as Record<string, unknown>)[key] = { calls, answers }
  mkdirSync(join(dir, 'bin'))
  const entryPath = join(dir, 'bin', 'token-goat.mjs')
  writeFileSync(entryPath, '', 'utf8')
  const answer = "const a = s.answers[event]; return a === undefined ? '' : JSON.stringify(a)"
  writeFileSync(join(dir, 'bin', 'token-goat-hook.mjs'), `export async function relayInProcess(event, payload, ...rest) { const s = globalThis[${JSON.stringify(key)}]; s.calls.push({ event, payload }); ${answer} }\n`, 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath }), 'utf8')
  return { dir, calls }
}

async function loadPi(answers: Record<string, unknown>): Promise<{ handlers: Record<string, Handler>; calls: Call[]; sent: unknown[] }> {
  const { dir, calls } = hookFixture(answers)
  const extPath = join(dir, 'extension.mjs')
  writeFileSync(extPath, transformSync(PI_EXTENSION_SCRIPT, { loader: 'ts', format: 'esm' }).code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const sent: unknown[] = []
  const mod = (await import(pathToFileURL(extPath).href)) as { default: (pi: unknown) => void }
  mod.default({ on: (n: string, h: Handler) => { handlers[n] = h }, sendMessage: (...a: unknown[]) => { sent.push(a) } })
  return { handlers, calls, sent }
}

async function loadOpenclaw(): Promise<{ handlers: Record<string, Handler>; calls: Call[] }> {
  const { dir, calls } = hookFixture({})
  const stubbed = OPENCLAW_PLUGIN_SCRIPT.replace('import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";', 'function definePluginEntry(cfg) { return cfg }')
  const pluginPath = join(dir, 'plugin.mjs')
  writeFileSync(pluginPath, transformSync(stubbed, { loader: 'ts', format: 'esm' }).code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const mod = (await import(pathToFileURL(pluginPath).href)) as { default: { register: (api: unknown) => void } }
  mod.default.register({ on: (n: string, h: Handler) => { handlers[n] = h } })
  return { handlers, calls }
}

const SPAWN_SLOT = '__tgCompactCwdSpawn'
async function loadOpencode(): Promise<{ hooks: Record<string, (i: unknown, o: unknown) => Promise<void>>; calls: Call[] }> {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-compact-oc-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const entry = join(dir, 'entry.cjs')
  writeFileSync(entry, '', 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath: entry }), 'utf8')
  const calls: Call[] = []
  const slot = globalThis as Record<string, unknown>
  slot[SPAWN_SLOT] = (command: string, args: string[], options?: { input?: string }) => {
    if (command !== process.execPath) return { status: 1, stdout: '' }
    calls.push({ event: args[2] ?? '', payload: JSON.parse(options?.input ?? '{}') as Record<string, unknown> })
    return { status: 0, stdout: '' }
  }
  const { code } = transformSync(OPENCODE_PLUGIN_SCRIPT, { loader: 'js', format: 'esm' })
  const patched = code.replace(/import \{ spawnSync \} from "node:child_process";?/, `const spawnSync = (...a) => globalThis.${SPAWN_SLOT}(...a);`)
  const file = join(dir, 'plugin.mjs')
  writeFileSync(file, patched, 'utf8')
  const mod = (await import(pathToFileURL(file).href)) as { TokenGoatPlugin: (ctx: { directory: string }) => Promise<Record<string, (i: unknown, o: unknown) => Promise<void>>> }
  return { hooks: await mod.TokenGoatPlugin({ directory: projectDir }), calls }
}

describe('a compaction carries the project folder so the manifest holds its notes', () => {
  it('pi: pre_compact names the project folder, and the manifest it asks for holds the note', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'pi'
    const { handlers, calls } = await loadPi({})
    await handlers['session_start']!({}, { cwd: projectDir })
    await handlers['session_before_compact']!({}, {})
    const sent = calls.find((c) => c.event === 'pre_compact')
    expect(sent?.payload['cwd']).toBe(projectDir)
    expect(manifestFor(sent!.payload)).toContain(NOTE)
  })

  it('opencode: pre_compact names the project folder, and the manifest it asks for holds the note', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'opencode'
    const { hooks, calls } = await loadOpencode()
    await hooks['experimental.session.compacting']!({ sessionID: 'ses_cwd' }, { context: [] })
    const sent = calls.find((c) => c.event === 'pre_compact')
    expect(sent?.payload['cwd']).toBe(projectDir)
    expect(manifestFor(sent!.payload)).toContain(NOTE)
  })

  it('openclaw: pre_compact names the workspace folder, and the manifest it asks for holds the note', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'openclaw'
    const { handlers, calls } = await loadOpenclaw()
    await handlers['before_compaction']!({}, { sessionId: 'oc-cwd', workspaceDir: projectDir })
    const sent = calls.find((c) => c.event === 'pre_compact')
    expect(sent?.payload['cwd']).toBe(projectDir)
    expect(manifestFor(sent!.payload)).toContain(NOTE)
  })
})

describe('pi hands a hint that comes without a rewritten output to the model', () => {
  const hint = 'This file is large; read one symbol with token-goat read "f::sym".'
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
  const textBlock = { type: 'text', text: 'file body' }
  const hinted = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: hint } }
  const readEvent = (content: unknown[]): Record<string, unknown> => ({ toolName: 'read', input: { path: join(tmpdir(), 'a.txt') }, content, isError: false })

  it('returns the original blocks unchanged plus one text block holding the hint', async () => {
    const { handlers } = await loadPi({ post_tool_use: hinted })
    const content = [textBlock, image]
    const out = (await handlers['tool_result']!(readEvent(content), { cwd: tmpdir() })) as { content?: unknown[] } | undefined
    expect(out?.content).toEqual([textBlock, image, { type: 'text', text: `[token-goat] ${hint}` }])
  })

  it('returns nothing when there is no hint', async () => {
    const { handlers } = await loadPi({ post_tool_use: {} })
    expect(await handlers['tool_result']!(readEvent([textBlock]), { cwd: tmpdir() })).toBeUndefined()
  })

  it('a rewritten output still wins over a hint', async () => {
    const both = { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: 'short', additionalContext: hint } }
    const { handlers } = await loadPi({ post_tool_use: both })
    const out = (await handlers['tool_result']!(readEvent([textBlock, image]), { cwd: tmpdir() })) as { content?: unknown[] } | undefined
    expect(out?.content).toEqual([{ type: 'text', text: 'short' }, image])
  })
})
