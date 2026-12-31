/** A shell call's own folder field is the folder its relative paths resolve in, on Gemini, Qwen, Kimi and Hermes (normalizePayload) and on OpenClaw (its plugin). Fixture provenance: FORMAT-DERIVED from the field names the report check 57 of 60 read in each host's own source on 2026-12-28 (Gemini run_shell_command `dir_path`, Qwen run_shell_command `directory`, Kimi Bash `cwd`, Hermes terminal `workdir`, OpenClaw exec `workdir`); not captured from a running host. The head -n output is HAND-DERIVED. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'

import { normalizePayload, type Harness } from '../src/hooks_cli.js'
import { OPENCLAW_PLUGIN_SCRIPT } from '../src/bridges/openclaw.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileLineRanges } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

interface HostRow {
  harness: Harness
  tool: string
  field: string
}

const ROWS: HostRow[] = [
  { harness: 'gemini', tool: 'run_shell_command', field: 'dir_path' },
  { harness: 'qwen', tool: 'run_shell_command', field: 'directory' },
  { harness: 'kimi', tool: 'Bash', field: 'cwd' },
  { harness: 'hermes', tool: 'terminal', field: 'workdir' },
]

function wire(row: HostRow, sessionCwd: string, input: Record<string, unknown>, output?: string): Record<string, unknown> {
  const base: Record<string, unknown> = { session_id: 's-own-folder', cwd: sessionCwd, tool_name: row.tool, tool_input: input }
  if (output === undefined) return base
  return { ...base, tool_response: row.harness === 'hermes' ? { output } : { llmContent: output, output, stdout: output, exit_code: 0 } }
}

describe('normalizePayload takes a shell call\'s own folder as the event folder', () => {
  const session = process.platform === 'win32' ? 'C:/proj' : '/proj'
  const absolute = process.platform === 'win32' ? 'C:/proj/packages/a' : '/proj/packages/a'

  for (const row of ROWS) {
    describe(row.harness, () => {
      it('an absolute folder is the event folder', () => {
        const out = normalizePayload(wire(row, session, { command: 'cat README.md', [row.field]: absolute }), row.harness)
        expect(out['tool_name']).toBe('Bash')
        expect(out['cwd']).toBe(absolute)
      })

      it('a relative folder is resolved against the session folder', () => {
        const out = normalizePayload(wire(row, session, { command: 'cat README.md', [row.field]: 'packages/a' }), row.harness)
        expect(out['cwd']).toBe(path.resolve(session, 'packages/a'))
      })

      it('an absent, empty or non-string folder keeps the session folder', () => {
        for (const bad of [undefined, '', 7, null, ['x']]) {
          const input: Record<string, unknown> = { command: 'cat README.md' }
          if (bad !== undefined) input[row.field] = bad
          expect(normalizePayload(wire(row, session, input), row.harness)['cwd'], JSON.stringify(bad)).toBe(session)
        }
      })
    })
  }

  it('Gemini keeps dir_path for its other tools: a Read still maps it to the file and a Grep to the path', () => {
    const read = normalizePayload({ session_id: 's', cwd: session, tool_name: 'read_file', tool_input: { dir_path: '/proj/a.ts' } }, 'gemini')
    expect(read['cwd']).toBe(session)
    expect((read['tool_input'] as Record<string, unknown>)['file_path']).toBe('/proj/a.ts')
    const grep = normalizePayload({ session_id: 's', cwd: session, tool_name: 'grep_search', tool_input: { pattern: 'x', dir_path: '/proj/a' } }, 'gemini')
    expect(grep['cwd']).toBe(session)
  })

  it('a non-shell tool on the other hosts keeps the session folder even when it carries the field', () => {
    const qwen = normalizePayload({ session_id: 's', cwd: session, tool_name: 'read_file', tool_input: { file_path: '/proj/a.ts', directory: '/elsewhere' } }, 'qwen')
    expect(qwen['cwd']).toBe(session)
    const kimi = normalizePayload({ session_id: 's', cwd: session, tool_name: 'Read', tool_input: { path: '/proj/a.ts', cwd: '/elsewhere' } }, 'kimi')
    expect(kimi['cwd']).toBe(session)
  })
})

describe('a read made in another folder is booked for that folder\'s file', () => {
  for (const row of ROWS) {
    it(`${row.harness}: head -n 30 README.md in packages/a books packages/a/README.md, not the root one`, async () => {
      clearModuleCaches()
      const root = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-own-folder-')))
      dirs.push(root)
      const sub = `${root}/packages/a`
      fs.mkdirSync(sub, { recursive: true })
      const text = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`).join('\n') + '\n'
      fs.writeFileSync(`${root}/README.md`, text)
      fs.writeFileSync(`${sub}/README.md`, text)
      const sid = `s-own-folder-${row.harness}-${process.pid}-${Math.random().toString(36).slice(2)}`
      const input = { command: 'head -n 30 README.md', [row.field]: sub }
      const shown = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join('\n')
      loadSessionState(sid)
      try {
        const raw = { ...wire(row, root, input, shown), session_id: sid }
        await postBashHandler(buildEvent('post_tool_use', normalizePayload(raw, row.harness)))
        expect(getFileLineRanges(`${sub}/README.md`)).toEqual([[1, 30]])
        expect(getFileLineRanges(`${root}/README.md`)).toEqual([])
      } finally {
        saveSessionState(sid)
      }
    })
  }
})

describe('the OpenClaw plugin sends the folder an exec call runs in', () => {
  type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>
  type Call = { event: string; payload: Record<string, unknown> }

  async function cwdsSent(params: Record<string, unknown>): Promise<{ pre: unknown; post: unknown; workspace: string }> {
    const dir = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-openclaw-folder-')))
    dirs.push(dir)
    const key = `__ownFolder_${Math.random().toString(36).slice(2)}`
    const calls: Call[] = []
    ;(globalThis as Record<string, unknown>)[key] = calls
    try {
      fs.mkdirSync(path.join(dir, 'bin'))
      const entryPath = path.join(dir, 'bin', 'token-goat.mjs')
      fs.writeFileSync(entryPath, '', 'utf8')
      const hookLib = `export async function relayInProcess(event, payload) { globalThis[${JSON.stringify(key)}].push({ event, payload }); return '' }`
      fs.writeFileSync(path.join(dir, 'bin', 'token-goat-hook.mjs'), hookLib, 'utf8')
      fs.writeFileSync(path.join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath }), 'utf8')
      const stubbed = OPENCLAW_PLUGIN_SCRIPT.replace('import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";', 'function definePluginEntry(cfg) { return cfg }')
      const pluginPath = path.join(dir, 'plugin.mjs')
      fs.writeFileSync(pluginPath, transformSync(stubbed, { loader: 'ts', format: 'esm' }).code, 'utf8')
      const handlers: Record<string, Handler> = {}
      const mod = (await import(pathToFileURL(pluginPath).href)) as { default: { register: (api: unknown) => void } }
      mod.default.register({ on: (n: string, h: Handler) => { handlers[n] = h } })
      const ctx = { sessionId: 's-oc', workspaceDir: dir }
      await handlers['before_tool_call']!({ toolName: 'exec', params, toolCallId: 'c1' }, ctx)
      await handlers['after_tool_call']!({ toolName: 'exec', params, toolCallId: 'c1', result: { output: 'x' } }, ctx)
      const pre = calls.find((c) => c.event === 'pre_tool_use')
      const post = calls.find((c) => c.event === 'post_tool_use')
      expect(pre, 'the pre hook was called').toBeDefined()
      expect(post, 'the post hook was called').toBeDefined()
      return { pre: pre?.payload['cwd'], post: post?.payload['cwd'], workspace: dir }
    } finally {
      delete (globalThis as Record<string, unknown>)[key]
    }
  }

  it('an absolute workdir is the folder, before and after the call', async () => {
    const workdir = process.platform === 'win32' ? 'C:/proj/sub' : '/proj/sub'
    const out = await cwdsSent({ command: 'cat x.ts', workdir })
    expect(out.pre).toBe(workdir)
    expect(out.post).toBe(workdir)
  })

  it('a relative workdir is resolved against the workspace', async () => {
    const out = await cwdsSent({ command: 'cat x.ts', workdir: 'sub' })
    expect(out.pre).toBe(path.resolve(out.workspace, 'sub'))
    expect(out.post).toBe(path.resolve(out.workspace, 'sub'))
  })

  it('an absent, empty or non-string workdir keeps the workspace', async () => {
    for (const bad of [undefined, '', 7]) {
      const params: Record<string, unknown> = { command: 'cat x.ts' }
      if (bad !== undefined) params['workdir'] = bad
      const out = await cwdsSent(params)
      expect(out.pre, JSON.stringify(bad)).toBe(out.workspace)
      expect(out.post, JSON.stringify(bad)).toBe(out.workspace)
    }
  })
})
