// A curl -o recall refuses a repeat download only while the saved file is the one that download wrote: another address saved to the same path, or any later write to it, makes the record stale. Driven through the real pre and post Bash hooks for a Claude Code payload and a Copilot CLI payload. Provenance: HAND-DERIVED row orders and file contents; payload shapes FORMAT-DERIVED from src/hook_adapters.ts (copilotCli input) as in tests/cli_read_repeat_run_folder_hooks.test.ts, not captured Copilot payloads.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const URL_A = 'https://example.com/a.json'
const URL_B = 'https://example.com/b.json'
const REFUSED = /already downloaded/
// A recent whole second, so the record is not aged out by the recall's own max age.
const T0 = Math.floor(Date.now() / 1000) - 60

type Host = 'claudecode' | 'copilot_cli'

const forward = (p: string): string => p.replaceAll(path.sep, '/')
const curl = (url: string, out: string): string => `curl -f ${url} -o ${out}`

/** The text a pre hook handed the model for the command, whichever channel it used. */
async function pre(host: Host, command: string, cwd: string): Promise<string> {
  if (host === 'claudecode') {
    return JSON.stringify(preBashHandler(makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 's-curl-stamp', raw: { cwd, tool_name: 'Bash', tool_input: { command } } })))
  }
  registerHook('pre_tool_use', preBashHandler, { toolName: 'Bash' })
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), cwd, sessionId: 's-curl-stamp-copilot' })
  const result = await runAdapter('copilot_cli', { event: 'preToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
  return result.stdout
}

/** The post hook for a finished download: the file is on disk with `body` when it runs. */
async function post(host: Host, command: string, cwd: string): Promise<void> {
  if (host === 'claudecode') {
    await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: 's-curl-stamp', raw: { cwd, tool_name: 'Bash', tool_input: { command }, tool_response: '' } }))
    return
  }
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  const input = JSON.stringify({ toolName: 'bash', toolArgs: JSON.stringify({ command }), toolResult: { resultType: 'success', textResultForLlm: '' }, cwd, sessionId: 's-curl-stamp-copilot' })
  await runAdapter('copilot_cli', { event: 'postToolUse', input }, { early: () => 0, relay: (event, payload, wait) => relayInProcess(event, payload, wait) })
}

describe('a curl -o recall names the download that wrote the file', () => {
  let base: string
  let out: string
  const savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  const savedSession = process.env['CLAUDE_CODE_SESSION_ID']
  const bodyA = JSON.stringify({ who: 'a', items: new Array(20).fill({ id: 1 }) })
  const bodyB = JSON.stringify({ who: 'b', items: new Array(20).fill({ id: 2 }) })

  beforeEach(() => {
    clearModuleCaches()
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-curl-stamp-'))
    out = forward(path.join(base, 'out.json'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
    if (savedSession === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
    else process.env['CLAUDE_CODE_SESSION_ID'] = savedSession
    fs.rmSync(base, { recursive: true, force: true })
  })

  /** Write `body` to the saved file with a fixed modified time, so two writes of the same length cannot be told apart by size or time. */
  function save(body: string): void {
    fs.writeFileSync(out, body)
    fs.utimesSync(out, T0, T0)
  }

  it('a record with no stored size (written before the stamp existed) lets the repeat through', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    save(bodyA)
    // The bare path is what an older build stored; the post hook of this build would add the stamp.
    const { recordCurlDownload } = await import('../src/session.js')
    recordCurlDownload(URL_A, out)
    expect(await pre('claudecode', curl(URL_A, out), forward(base))).not.toMatch(REFUSED)
  })

  for (const host of ['claudecode', 'copilot_cli'] as const) {
    it(`${host}: address a twice with the file untouched stays refused`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      save(bodyA)
      await post(host, curl(URL_A, out), forward(base))
      expect(await pre(host, curl(URL_A, out), forward(base))).toMatch(REFUSED)
    })

    it(`${host}: a, b on the same path, then a again, is let through even when size and time match`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      save(bodyA)
      await post(host, curl(URL_A, out), forward(base))
      save(bodyB)
      await post(host, curl(URL_B, out), forward(base))
      expect(bodyB.length).toBe(bodyA.length)
      expect(await pre(host, curl(URL_A, out), forward(base))).not.toMatch(REFUSED)
    })

    it(`${host}: a file rewritten by an editor after the download lets the repeat through`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      save(bodyA)
      await post(host, curl(URL_A, out), forward(base))
      fs.writeFileSync(out, bodyA)
      fs.utimesSync(out, T0 + 5, T0 + 5)
      expect(await pre(host, curl(URL_A, out), forward(base))).not.toMatch(REFUSED)
    })

    it(`${host}: a file grown by an editor after the download lets the repeat through`, async () => {
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
      save(bodyA)
      await post(host, curl(URL_A, out), forward(base))
      fs.writeFileSync(out, bodyA + '\n// edited')
      fs.utimesSync(out, T0, T0)
      expect(await pre(host, curl(URL_A, out), forward(base))).not.toMatch(REFUSED)
    })
  }
})
