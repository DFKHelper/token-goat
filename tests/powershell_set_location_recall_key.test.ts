// A PowerShell line that starts `Set-Location DIR;` (or `sl DIR;`) was keyed by the pre hook without that head and by the post hook with it, so the output the post hook stored under one key was never offered to the pre hook asking under the other: the same build, run twice, was never recalled. The post hook now strips the same head through the same helper, only where the call ran in PowerShell; a Bash command that starts with `sl` runs a program of that name and keeps it. Commands are HAND-DERIVED from PowerShell's documented Set-Location (alias sl) and the cargo build line the neighbouring cd-key tests use; the Claude Code PowerShell envelope is the CAPTURE shape tests/bash_cd_prefixed_output_cache_key.test.ts documents, and the Copilot CLI payload is FORMAT-DERIVED from src/hook_adapters.ts (toolName, toolArgs, toolResult.textResultForLlm, sessionId, cwd), not a captured Copilot payload.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { resolveBashCall } from '../src/hooks_bash_commands.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'
import type * as UtilModule from '../src/util.js'
import { KILLED_GIT, cannedFingerprintAnswer, cannedGit } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'

// The git fingerprint a stored output is judged stale by is answered as git answers outside a repository, so a loaded machine cannot make a stored build read as stale.
const seam = vi.hoisted(() => ({ canned: null as CannedGit | null }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => (seam.canned === null ? actual.runGit(args, opts) : (cannedFingerprintAnswer(seam.canned, opts?.cwd, args) ?? KILLED_GIT)),
  }
})

const ORIG_HARNESS = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
const OUTPUT = Array.from({ length: 30 }, (_, i) => `   Compiling writer-part${i} v0.1.0`).join('\n') + '\n    Finished dev [unoptimized + debuginfo] target(s) in 4.20s'
const dirs: string[] = []

beforeEach(() => {
  seam.canned = cannedGit()
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
})

afterEach(() => {
  seam.canned = null
  vi.unstubAllEnvs()
  invalidateConfigCache()
  if (ORIG_HARNESS === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = ORIG_HARNESS
  clearModuleCaches()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function project(): string {
  const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sl-key-')))
  dirs.push(root)
  fs.mkdirSync(path.join(root, 'sub'))
  return root
}

function newSession(): string {
  return `s-sl-key-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

type Host = 'claude_code' | 'copilot_cli'

function claudeEvent(tool: 'PowerShell' | 'Bash', sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use'): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: tool, tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: OUTPUT, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: tool, toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

/** Runs the command's post hook, then its pre hook, and returns the text the pre hook offered. */
async function runTwice(host: Host, tool: 'PowerShell' | 'Bash', root: string, command: string, secondCommand = command, secondCwd = root): Promise<string> {
  const sid = newSession()
  clearModuleCaches()
  if (host === 'claude_code') {
    await asHook(sid, () => postBashHandler(claudeEvent(tool, sid, root, command, 'post_tool_use')))
    const out = await asHook(sid, () => preBashHandler(claudeEvent(tool, sid, secondCwd, secondCommand, 'pre_tool_use')))
    return out.hookType === 'context' ? out.context : ''
  }
  // clearModuleCaches() empties the hook registry, so the relay needs its Bash handlers registered again; Copilot CLI's answer cannot carry a hint, so the handler's own output is what is read.
  let seen: HookOutput | undefined
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  registerHook('pre_tool_use', (event) => {
    seen = preBashHandler(event)
    return seen
  }, { toolName: 'Bash' })
  const run = { early: () => 0, relay: (event: string, payload: string, wait: number) => relayInProcess(event, payload, wait) }
  const postInput = JSON.stringify({ sessionId: sid, toolName: 'bash', toolArgs: JSON.stringify({ command }), toolResult: { resultType: 'success', textResultForLlm: OUTPUT }, cwd: root })
  await runAdapter('copilot_cli', { event: 'postToolUse', input: postInput }, run)
  const preInput = JSON.stringify({ sessionId: sid, toolName: 'bash', toolArgs: JSON.stringify({ command: secondCommand }), cwd: secondCwd })
  await runAdapter('copilot_cli', { event: 'preToolUse', input: preInput }, run)
  return seen?.hookType === 'context' ? seen.context : ''
}

(process.platform === 'win32' ? describe : describe.skip).each(['claude_code', 'copilot_cli'] as const)('a Set-Location head is keyed the same by both hooks (%s)', (host) => {
  it.each([['Set-Location', 'Set-Location sub; cargo build'], ['sl', 'sl sub; cargo build'], ['Set-Location with &&', 'Set-Location sub && cargo build']])('%s: the second run is offered the stored output', async (_name, command) => {
    const text = await runTwice(host, 'PowerShell', project(), command)
    expect(text).toContain('bash-output ')
  })

  it('the stored output is the one of the folder the head names, not of the folder the call started in', async () => {
    const root = project()
    const text = await runTwice(host, 'PowerShell', root, 'Set-Location sub; cargo build', 'cargo build', root)
    expect(text).not.toContain('bash-output ')
    expect(await runTwice(host, 'PowerShell', root, 'Set-Location sub; cargo build', 'cargo build', path.join(root, 'sub'))).toContain('bash-output ')
  })
})

describe('where the head is stripped', () => {
  it('a PowerShell call drops the head and runs in the folder it names', () => {
    const start = normalizePath(os.tmpdir())
    const call = resolveBashCall('Set-Location sub; cargo build', start, true)
    expect(call.cmd).toBe('cargo build')
    expect(call.runDir).toBe(normalizePath(path.join(start, 'sub')))
    expect(resolveBashCall('sl sub; cargo build', start, true).cmd).toBe('cargo build')
  })

  it('a Bash command that starts with sl keeps it, and keeps the folder it started in', () => {
    const start = normalizePath(os.tmpdir())
    const call = resolveBashCall('sl sub; cargo build', start)
    expect(call.cmd).toBe('sl sub; cargo build')
    expect(call.runDir).toBe(start)
  })

  it('a command without such a prefix keeps its folder in either shell', () => {
    const start = normalizePath(os.tmpdir())
    expect(resolveBashCall('cargo build', start, true).runDir).toBe(start)
    expect(resolveBashCall('cargo build', start).runDir).toBe(start)
    expect(resolveBashCall('cargo build', null, true).runDir).toBeNull()
  })

  it('a cd head is still stripped in both shells', () => {
    const start = normalizePath(os.tmpdir())
    expect(resolveBashCall('cd sub && cargo build', start).cmd).toBe('cargo build')
    expect(resolveBashCall('cd sub; cargo build', start, true).cmd).toBe('cargo build')
  })
})

describe.skipIf(process.platform !== 'win32')('a Bash command that starts with sl is not recalled as the command after it', () => {
  it('claude_code', async () => {
    const root = project()
    expect(await runTwice('claude_code', 'Bash', root, 'sl sub; cargo build', 'cargo build', root)).not.toContain('bash-output ')
  })
})
