/** The "prior issues resolved" rerun note compares a run only with one this session saw. The output store is shared by every session, so the first run of a command in one session used to be compared with another agent's run of it and got a note about a run it never saw. A rerun inside one session (a main thread, or a subagent with its own state key) still gets the note, on the Claude Code and the Copilot CLI payload shapes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateConfigCache } from '../src/config.js'
import { sessionStateKey, type HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { getSessionBashReruns } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'
import type * as UtilModule from '../src/util.js'
import { KILLED_GIT, cannedFingerprintAnswer, cannedGit } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'

// Seam over the git calls that fingerprint a directory, answered as git answers outside any repository, which is where these rows run (a fresh temp directory); same seam as bash_cd_prefixed_output_cache_key.test.ts.
const seam = vi.hoisted(() => ({ canned: null as CannedGit | null }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => (seam.canned === null ? actual.runGit(args, opts) : (cannedFingerprintAnswer(seam.canned, opts?.cwd, args) ?? KILLED_GIT)),
  }
})

// HAND-DERIVED: 30 compiler-error rows so the body clears the 512-byte recall floor, and a clean build; the same two bodies as bash_cd_prefixed_output_cache_key.test.ts.
const FAILING = Array.from({ length: 30 }, (_, i) => `error[E0425]: cannot find value \`limit${i}\` in this scope`).join('\n')
const CLEAN = Array.from({ length: 30 }, (_, i) => `   Compiling writer-part${i} v0.1.0`).join('\n') + '\n    Finished dev [unoptimized + debuginfo] target(s) in 4.20s'
const NOTE = '[token-goat: delta] 30 of 30 prior issues resolved; remaining: 0'

const dirs: string[] = []

beforeEach(() => {
  seam.canned = cannedGit()
  clearModuleCaches()
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
})

afterEach(() => {
  seam.canned = null
  vi.unstubAllEnvs()
  invalidateConfigCache()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

type Host = 'claudecode' | 'copilot_cli'

function newSession(): string {
  return `s-rerun-note-${process.pid}-${Math.random().toString(36).slice(2)}`
}

function text(result: HookOutput): string {
  return result.hookType === 'context' ? result.context : ''
}

// CAPTURE: the Claude Code Bash envelope (tool_response { stdout, stderr, interrupted, isImage, noOutputExpected }) is recorded in tests/hooks_real_harness_payload_shape.test.ts. FORMAT-DERIVED for Copilot CLI: the bridge hands the post hook a string result under `_tg_harness: 'copilot_cli'`, as tests/bash_real_outcome_booking.test.ts feeds it.
async function post(sid: string, cwd: string, stdout: string, host: Host, agentId?: string): Promise<HookOutput> {
  const toolInput = { command: 'cargo build' }
  const response: unknown = host === 'copilot_cli' ? stdout : { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: toolInput, tool_response: response, ...(host === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}), ...(agentId === undefined ? {} : { agent_id: agentId }) }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: sid, agentId, raw }
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
  const key = sessionStateKey(event)
  loadSessionState(key)
  try {
    return await postBashHandler(event)
  } finally {
    saveSessionState(key)
    delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  }
}

function rerunsOf(sid: string): number {
  loadSessionState(sid)
  return getSessionBashReruns().length
}

describe('the rerun note needs a prior run this session saw', () => {
  for (const host of ['claudecode', 'copilot_cli'] as const) {
    it(`${host}: a first run after another session ran the command gets no note, and no rerun mark`, async () => {
      const cwd = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rerun-note-')))
      dirs.push(cwd)
      const a = newSession()
      const b = newSession()
      await post(a, cwd, FAILING, host)
      const first = await post(b, cwd, CLEAN, host)
      expect(text(first)).not.toContain('[token-goat: delta]')
      expect(rerunsOf(b)).toBe(0)
      // Positive control: the same session running it again, with a changed result, still gets the note.
      const again = await post(b, cwd, FAILING, host)
      expect(text(again)).toContain('[token-goat: delta]')
      expect(rerunsOf(b)).toBe(1)
    })
  }

  it('a rerun inside one session gets the note', async () => {
    const cwd = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rerun-note-')))
    dirs.push(cwd)
    const sid = newSession()
    await post(sid, cwd, FAILING, 'claudecode')
    expect(text(await post(sid, cwd, CLEAN, 'claudecode'))).toContain(NOTE)
  })

  it('a subagent has its own state: its own rerun gets the note, and the parent run does not count for it', async () => {
    const cwd = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rerun-note-')))
    dirs.push(cwd)
    const sid = newSession()
    const agent = 'a3fa4da94f851e86f'
    await post(sid, cwd, FAILING, 'claudecode')
    expect(text(await post(sid, cwd, CLEAN, 'claudecode', agent))).not.toContain('[token-goat: delta]')
    expect(text(await post(sid, cwd, FAILING, 'claudecode', agent))).toContain('[token-goat: delta]')
  })

  it('an identical rerun whose output holds a secret is no change', async () => {
    const cwd = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rerun-note-')))
    dirs.push(cwd)
    const sid = newSession()
    // HAND-DERIVED: a GitHub token shape the redactor strips; the stored text carries the placeholder, the live text the token.
    const withSecret = `${FAILING}\nGITHUB_TOKEN=ghp_${'a1B2c3D4e5'.repeat(4)}`
    await post(sid, cwd, withSecret, 'claudecode')
    expect(text(await post(sid, cwd, withSecret, 'claudecode'))).not.toContain('output changed')
  })
})
