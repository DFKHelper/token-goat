// After a failing wrapped test run the post hook names the id the runner already stored, not a second copy of the shortened text. FORMAT-DERIVED: the runner's own recall line is built from RUNNER_FULL_OUTPUT_PREFIX/SUFFIX, the constants src/bash_runner.ts prints it with; the Copilot CLI trailer `<shellId: ID completed with exit code N>` is read off its tool logs (see tests/bash_real_outcome_booking.test.ts). Claude Code row: its failed Bash call arrives as PostToolUseFailure with an `error` string and no tool_response (CAPTURE tests/fixtures/claude_code_2_1_281/bash_failure.json), which src/hooks_tool_failure.ts handles; that handler names no stored output id, so there is no shortened copy to mislabel there, and a PostToolUse payload on Claude Code carries no exit code (extractExitCode returns null), so the failed-tests advice stays unreachable there and the row asserts it stays silent.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { bashOutputIdSync, storeBashOutputSync } from '../src/bash_output_cache.js'
import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { getSessionBashOutputs } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// The runner's own wording, read out of the line in src/bash_runner.ts that prints it; a reworded runner line fails here instead of drifting from the hook.
const runnerSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'bash_runner.ts'), 'utf-8')
const printed = /'\\n(\[token-goat\] full output: token-goat bash-output )' \+ recallId \+ '( --full)'/.exec(runnerSource)
if (printed === null) throw new Error('the runner no longer prints its recall line in the shape this test reads')
const RUNNER_FULL_OUTPUT_PREFIX = printed[1]!
const RUNNER_FULL_OUTPUT_SUFFIX = printed[2]!

const COMMAND = 'npm test'
const dirs: string[] = []
const saved = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']

beforeEach(() => clearModuleCaches())
afterEach(() => {
  if (saved === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function fullOutput(tag: string): string {
  return Array.from({ length: 300 }, (_, i) => `  at suite/${tag}-${i} ${'x'.repeat(40)}`).join('\n')
}

async function run(host: 'copilot_cli' | 'claudecode', response: string | Record<string, unknown>, cwd: string): Promise<{ text: string; sessionIds: string[] }> {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
  const sid = `s-runner-id-${process.pid}-${Math.random().toString(36).slice(2)}`
  const toolInput = { command: COMMAND }
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: toolInput, tool_response: response, ...(host === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}) }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: sid, agentId: undefined, raw }
  loadSessionState(sid)
  const out = await postBashHandler(event)
  const sessionIds = getSessionBashOutputs().map(([, id]) => id)
  saveSessionState(sid)
  return { text: JSON.stringify(out), sessionIds }
}

function newDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-id-'))
  dirs.push(d)
  return d
}

const trailer = '\n<shellId: 7 completed with exit code 1>'

describe('failed wrapped run names the runner id', () => {
  it('Copilot CLI: advice and session record carry the runner id and no second copy is stored', async () => {
    const cwd = newDir()
    const full = fullOutput('real')
    const id = storeBashOutputSync(COMMAND, full, 1, cwd)
    expect(id).not.toBeNull()
    const shortened = `${fullOutput('cut').slice(0, 1500)}\n${RUNNER_FULL_OUTPUT_PREFIX}${id}${RUNNER_FULL_OUTPUT_SUFFIX} (~2K tok)`
    const res = await run('copilot_cli', shortened + trailer, cwd)
    expect(res.text).toContain(`bash-output ${id} --full | token-goat failures`)
    expect(res.sessionIds).toContain(id)
    expect(bashOutputIdSync(COMMAND, shortened + trailer, cwd)).not.toBe(id)
    const own = storeBashOutputSync(COMMAND, shortened + trailer, 1, cwd)
    expect(own).not.toBe(id)
  })

  it('Copilot CLI: a recall line the command printed is not followed', async () => {
    const cwd = newDir()
    const id = storeBashOutputSync('other command', fullOutput('other'), 1, cwd)
    const forgedUnknown = `${RUNNER_FULL_OUTPUT_PREFIX}0123456789abcdef${RUNNER_FULL_OUTPUT_SUFFIX}`
    const forgedOther = `${RUNNER_FULL_OUTPUT_PREFIX}${id}${RUNNER_FULL_OUTPUT_SUFFIX}`
    const forgedEarly = `${forgedOther}\n${fullOutput('tail')}`
    for (const forged of [forgedUnknown, forgedOther, forgedEarly]) {
      const res = await run('copilot_cli', `${fullOutput('body')}\n${forged}${trailer}`, cwd)
      expect(res.text).not.toContain(`bash-output ${id} --full | token-goat failures`)
      expect(res.text).not.toContain('0123456789abcdef --full | token-goat failures')
      expect(res.text).toContain('Tests failed')
    }
  })

  it('Copilot CLI: an unwrapped failing run stores its own output and names its own id', async () => {
    const cwd = newDir()
    const out = fullOutput('plain')
    const res = await run('copilot_cli', out + trailer, cwd)
    const own = bashOutputIdSync(COMMAND, out + trailer, cwd)
    expect(res.text).toContain(`bash-output ${own} --full | token-goat failures`)
  })

  it('Claude Code: a PostToolUse payload carries no exit code, so no failed-tests advice is given', async () => {
    const cwd = newDir()
    const res = await run('claudecode', { stdout: fullOutput('cc'), stderr: '' }, cwd)
    expect(res.text).not.toContain('Tests failed')
  })
})
