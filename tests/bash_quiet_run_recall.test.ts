// A run whose stderr went to a file or to the null device shares a recall key with the plain run of the same command, so a plain run made to see the error was answered from the quiet run's record, which holds no error text. The pre hook now answers a plain run only from a record that kept stderr; a stream merge (`2>&1`) still counts as plain, and the plain-first, quiet-second order is still answered because that record holds more.

import * as fs from 'node:fs'
import * as os from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type * as UtilModule from '../src/util.js'
import { KILLED_GIT, cannedFingerprintAnswer, cannedGit } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'

// Seam over the git calls that fingerprint a directory, so a loaded machine cannot make a stored build read as stale; the same seam tests/bash_cd_prefixed_output_cache_key.test.ts uses.
const seam = vi.hoisted(() => ({ canned: null as CannedGit | null }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => (seam.canned === null ? actual.runGit(args, opts) : (cannedFingerprintAnswer(seam.canned, opts?.cwd, args) ?? KILLED_GIT)),
  }
})

// HAND-DERIVED: tsc's `error TS2304` diagnostic shape, 30 lines so the body clears the 512-byte recall floor.
const FAILING = Array.from({ length: 30 }, (_, i) => `src/a${i}.ts(1,1): error TS2304: Cannot find name 'limit${i}'.`).join('\n')
const BASE = 'npx tsc --noEmit'

interface Host {
  /** Runs the command's post hook with its output. */
  post(command: string, output: string): Promise<void>
  /** True when the command's pre hook answers with a recall hint. */
  recalls(command: string): Promise<boolean>
}

let dir = ''
let counter = 0

function claudeHost(): Host {
  const sid = `s-quiet-claude-${process.pid}-${counter++}`
  const event = (eventName: 'pre_tool_use' | 'post_tool_use', command: string, output: string): HookEvent => {
    const raw: Record<string, unknown> = { cwd: dir, tool_name: 'Bash', tool_input: { command } }
    // FORMAT-DERIVED: the Bash tool_response keys Claude Code sends, as tests/hooks_real_harness_payload_shape.test.ts records them.
    if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: output, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
    return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
  }
  const asHook = async <T>(handle: () => T | Promise<T>): Promise<T> => {
    loadSessionState(sid)
    try {
      return await handle()
    } finally {
      saveSessionState(sid)
    }
  }
  return {
    async post(command, output) {
      await asHook(() => postBashHandler(event('post_tool_use', command, output)))
    },
    async recalls(command) {
      const result = await asHook(() => preBashHandler(event('pre_tool_use', command, '')))
      return result.hookType === 'context' && result.context.includes('bash-output')
    },
  }
}

function copilotHost(): Host {
  const sessionId = `s-quiet-copilot-${process.pid}-${counter++}`
  registerHook('pre_tool_use', preBashHandler, { toolName: 'Bash' })
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  const run = async (event: string, extra: Record<string, unknown>, command: string): Promise<string> => {
    // FORMAT-DERIVED: the Copilot CLI payloads src/hook_adapters.ts canonicalizes (toolName, toolArgs as a JSON string, toolResult.textResultForLlm), built as tests/bash_head_bounded_output.test.ts builds them.
    const input = JSON.stringify({ sessionId, toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd: dir, ...extra })
    const result = await runAdapter('copilot_cli', { event, input }, { early: () => 0, relay: (e, payload, harnessWaitMs) => relayInProcess(e, payload, harnessWaitMs) })
    return result.stdout
  }
  return {
    async post(command, output) {
      await run('postToolUse', { toolResult: { resultType: 'success', textResultForLlm: output } }, command)
    },
    async recalls(command) {
      return (await run('preToolUse', {}, command)).includes('bash-output')
    },
  }
}

const HOSTS: Array<[string, () => Host]> = [
  ['Claude Code', claudeHost],
  ['Copilot CLI', copilotHost],
]

let priorHarness: string | undefined

beforeEach(() => {
  seam.canned = cannedGit()
  clearModuleCaches()
  dir = normalizePath(fs.mkdtempSync(`${os.tmpdir()}/tg-quiet-run-`))
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
  priorHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
})

afterEach(() => {
  seam.canned = null
  vi.unstubAllEnvs()
  invalidateConfigCache()
  if (priorHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = priorHarness
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe.each(HOSTS)('a run with its stderr hidden, on %s', (_name, makeHost) => {
  it.each(['2>/dev/null', '2>err.log', '2>> err.log', '2> "err.log"', "2> 'err.log'"])('does not answer the plain run from a run quieted with %s', async (redirect) => {
    const host = makeHost()
    await host.post(`${BASE} ${redirect}`, FAILING)
    expect(await host.recalls(BASE)).toBe(false)
  })

  it('answers the same quiet command again', async () => {
    const host = makeHost()
    await host.post(`${BASE} 2>/dev/null`, FAILING)
    expect(await host.recalls(`${BASE} 2>/dev/null`)).toBe(true)
  })

  it('answers the same plain command again', async () => {
    const host = makeHost()
    await host.post(BASE, FAILING)
    expect(await host.recalls(BASE)).toBe(true)
  })

  it('answers a quiet run after a plain run, which holds more', async () => {
    const host = makeHost()
    await host.post(BASE, FAILING)
    expect(await host.recalls(`${BASE} 2>/dev/null`)).toBe(true)
  })

  it('still answers the plain run after a stream merge', async () => {
    const host = makeHost()
    await host.post(`${BASE} 2>&1`, FAILING)
    expect(await host.recalls(BASE)).toBe(true)
  })

  it('keeps today\'s answer for the plain run after a piped tail', async () => {
    const host = makeHost()
    await host.post(`${BASE} | tail -5`, FAILING)
    expect(await host.recalls(BASE)).toBe(false)
  })
})
