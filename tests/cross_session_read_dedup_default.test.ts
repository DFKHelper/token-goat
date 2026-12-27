import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { relayInProcess } from '../src/relay.js'

// The default-on path, driven through the production relay (the same entry the hook process uses): no config file, no TOKEN_GOAT_CROSS_SESSION_READ_DEDUP. Payload keys follow tests/call_streak.test.ts, which copies them from a Claude Code capture (CAPTURE: tests/fixtures/claude_code_2_1_281/read_file_missing.json). The Read success tool_response shape is FORMAT-DERIVED from hooks_read_post.ts, with no captured fixture in this repo.

const ENV_KEYS = ['TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'TOKEN_GOAT_CROSS_SESSION_READ_DEDUP'] as const
const savedEnv: Record<string, string | undefined> = {}
const dirs: string[] = []

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  process.env['CLAUDE_CODE_ENTRYPOINT'] = 'claude-vscode'
  delete process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP']
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function makeProject(): { repo: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-flip-'))
  dirs.push(root)
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  fs.writeFileSync(path.join(repo, '.git'), '')
  const file = path.join(repo, 'shared.txt')
  fs.writeFileSync(file, 'shared content\n')
  return { repo, file }
}

function base(sessionId: string, cwd: string, hookEventName: string, toolUseId: string | undefined, file: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd,
    prompt_id: randomUUID(),
    permission_mode: 'bypassPermissions',
    hook_event_name: hookEventName,
    tool_name: 'Read',
    ...(toolUseId !== undefined ? { tool_use_id: toolUseId } : {}),
    tool_input: { file_path: file },
  }
}

// An omitted id draws a fresh one per event; null sends no tool_use_id at all, as some hosts do.
function idOf(id: string | null | undefined): string | undefined {
  return id === null ? undefined : (id ?? `toolu_${randomUUID()}`)
}

async function pre(sessionId: string, cwd: string, file: string, id?: string | null): Promise<string> {
  return relayInProcess('pre_tool_use', base(sessionId, cwd, 'PreToolUse', idOf(id), file))
}

async function post(sessionId: string, cwd: string, file: string, id?: string | null): Promise<string> {
  return relayInProcess('post_tool_use', {
    ...base(sessionId, cwd, 'PostToolUse', idOf(id), file),
    tool_response: { type: 'text', file: { filePath: file, content: fs.readFileSync(file, 'utf8') } },
  })
}

function contextOf(emitted: string): string {
  const parsed = JSON.parse(emitted) as { hookSpecificOutput?: { additionalContext?: string } }
  return parsed.hookSpecificOutput?.additionalContext ?? ''
}

const CROSS_SESSION = /Verified cross-session evidence exists|already been read by another agent/

describe('cross-session read dedup, default-on path (production relay, no injected config)', () => {
  it('session B gets the cross-session hint for a file session A read unchanged', async () => {
    const { repo, file } = makeProject()
    const sessionA = `flip-a-${randomUUID()}`
    const sessionB = `flip-b-${randomUUID()}`

    await pre(sessionA, repo, file)
    await post(sessionA, repo, file)

    const outB = await pre(sessionB, repo, file)
    expect(contextOf(outB)).toMatch(CROSS_SESSION)
  })

  it('session A re-reading its own unchanged file gets the same-session wording, never the cross-session evidence wording', async () => {
    const { repo, file } = makeProject()
    const sessionA = `flip-a-${randomUUID()}`

    await pre(sessionA, repo, file)
    await post(sessionA, repo, file)

    const reread = contextOf(await pre(sessionA, repo, file))
    expect(reread).not.toMatch(/Verified cross-session evidence exists/)
  })

  it('a re-read gets no cross-session wording when pre and post of the first read carry the same tool_use_id, as hosts send it', async () => {
    const { repo, file } = makeProject()
    const sessionA = `flip-a-${randomUUID()}`
    const id = `toolu_${randomUUID()}`

    await pre(sessionA, repo, file, id)
    await post(sessionA, repo, file, id)

    expect(contextOf(await pre(sessionA, repo, file))).not.toMatch(CROSS_SESSION)
  })

  it('a re-read gets no cross-session wording when the host sends no tool_use_id at all', async () => {
    const { repo, file } = makeProject()
    const sessionA = `flip-a-${randomUUID()}`

    await pre(sessionA, repo, file, null)
    await post(sessionA, repo, file, null)

    expect(contextOf(await pre(sessionA, repo, file, null))).not.toMatch(CROSS_SESSION)
  })

  it('TOKEN_GOAT_CROSS_SESSION_READ_DEDUP=0 turns the cross-session hint off (same flow with no override still gets it)', async () => {
    // Positive control: defaults, no env override. Proves the flow below reaches the hint when nothing turns it off.
    const control = makeProject()
    const controlA = `flip-a-${randomUUID()}`
    const controlB = `flip-b-${randomUUID()}`
    await pre(controlA, control.repo, control.file)
    await post(controlA, control.repo, control.file)
    expect(contextOf(await pre(controlB, control.repo, control.file))).toMatch(CROSS_SESSION)

    // Env-off case: the same flow with the switch set to 0 must not get the hint.
    process.env['TOKEN_GOAT_CROSS_SESSION_READ_DEDUP'] = '0'
    const { repo, file } = makeProject()
    const sessionA = `flip-a-${randomUUID()}`
    const sessionB = `flip-b-${randomUUID()}`

    await pre(sessionA, repo, file)
    await post(sessionA, repo, file)

    const outB = await pre(sessionB, repo, file)
    expect(contextOf(outB)).not.toMatch(CROSS_SESSION)
  })
})
