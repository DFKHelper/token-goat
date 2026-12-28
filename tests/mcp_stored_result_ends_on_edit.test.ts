// A stored MCP result stops being served once the session's own Edit, Write or shell command may have changed what it showed. FORMAT-DERIVED: the tool names and payload shapes follow Claude Code's PostToolUse input (tool_name Edit/Write/Bash, tool_input file_path/content/command; https://code.claude.com/docs/en/hooks) and the filesystem server's read_text_file tool (modelcontextprotocol/servers, src/filesystem). Results are made-up text. Driven through relayInProcess, pre then post, in the shipped order.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { relayInProcess } from '../src/relay.js'
import { BASH_OUTPUT_SUBDIR, getBashOutput } from '../src/bash_output_cache.js'
import { dataDir } from '../src/constants.js'
import { markMcpSessionEdit, mcpOutputId } from '../src/mcp_cache.js'

const DENIED = /"permissionDecision":\s*"deny"|"decision":\s*"block"/i
const TEXT = 'line one of the file\nline two of the file\n'.repeat(6)
const READ = 'mcp__filesystem__read_text_file'

let project: string
let file: string
let seq = 0

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'tg-mcpe-'))
  file = join(project, 'notes.txt')
  writeFileSync(file, 'one\n')
})

afterEach(() => {
  rmSync(project, { recursive: true, force: true })
})

async function pre(sid: string, tool: string, input: Record<string, unknown>): Promise<string> {
  seq += 1
  return relayInProcess('pre_tool_use', { session_id: sid, cwd: project, permission_mode: 'default', tool_name: tool, tool_input: input, tool_use_id: `toolu_e_${seq}`, hook_event_name: 'PreToolUse' })
}

async function post(sid: string, tool: string, input: Record<string, unknown>, response: unknown): Promise<void> {
  seq += 1
  await relayInProcess('post_tool_use', { session_id: sid, cwd: project, permission_mode: 'default', tool_name: tool, tool_input: input, tool_use_id: `toolu_e_${seq}`, hook_event_name: 'PostToolUse', tool_response: response })
}

async function readViaMcp(sid: string): Promise<string> {
  const input = { path: file }
  const out = await pre(sid, READ, input)
  await post(sid, READ, input, { content: [{ type: 'text', text: TEXT }] })
  return out
}

function blobCount(): number {
  const root = join(dataDir(), BASH_OUTPUT_SUBDIR)
  const walk = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? walk(join(dir, e.name)) : 1), 0)
  try {
    return walk(root)
  } catch {
    return 0
  }
}

describe('a stored MCP file read after the session changed files', () => {
  it('is still answered from the store when nothing ran in between', async () => {
    const sid = `mcpe-${Date.now()}-a`
    await readViaMcp(sid)
    expect(await readViaMcp(sid)).toMatch(DENIED)
  })

  it('runs again after an Edit', async () => {
    const sid = `mcpe-${Date.now()}-b`
    await readViaMcp(sid)
    const edit = { file_path: file, old_string: 'one', new_string: 'two' }
    await post(sid, 'Edit', edit, { filePath: file, success: true })
    expect(await readViaMcp(sid)).not.toMatch(DENIED)
  })

  it('runs again after a Write', async () => {
    const sid = `mcpe-${Date.now()}-c`
    await readViaMcp(sid)
    const write = { file_path: file, content: 'three\n' }
    await post(sid, 'Write', write, { type: 'update', filePath: file })
    expect(await readViaMcp(sid)).not.toMatch(DENIED)
  })

  it('runs again after a shell command that writes, a failed one included', async () => {
    const sid = `mcpe-${Date.now()}-d`
    await readViaMcp(sid)
    const sh = { command: 'echo four > notes.txt' }
    await post(sid, 'Bash', sh, { stdout: '', stderr: '', interrupted: false })
    expect(await readViaMcp(sid)).not.toMatch(DENIED)
    const failing = { command: 'sed -i s/four/five/ notes.txt' }
    await post(sid, 'Bash', failing, { stdout: '', stderr: 'sed: no such file', interrupted: false, is_error: true })
    expect(await readViaMcp(sid)).not.toMatch(DENIED)
  })

  it.each(['git status', 'ls -la', 'git log --oneline -5 | head -3'])('is still answered from the store after the read-only command %s', async (command) => {
    const sid = `mcpe-${Date.now()}-e-${command.length}`
    await readViaMcp(sid)
    await post(sid, 'Bash', { command }, { stdout: 'x\n', stderr: '', interrupted: false })
    expect(await readViaMcp(sid)).toMatch(DENIED)
  })
})

describe('the marker an edit writes', () => {
  it('is not written for a session that holds no MCP result', async () => {
    const sid = `mcpe-${Date.now()}-f`
    const before = blobCount()
    await post(sid, 'Edit', { file_path: file, old_string: 'one', new_string: 'two' }, { filePath: file, success: true })
    await post(sid, 'Bash', { command: 'echo x > notes.txt' }, { stdout: '', stderr: '', interrupted: false })
    expect(markMcpSessionEdit(sid)).toBe(false)
    expect(getBashOutput(mcpOutputId(sid, 'write:*'))).toBeNull()
    expect(blobCount()).toBe(before)
  })

  it('is written once the session holds one', async () => {
    const sid = `mcpe-${Date.now()}-g`
    await readViaMcp(sid)
    expect(getBashOutput(mcpOutputId(sid, 'write:*'))).toBeNull()
    await post(sid, 'Edit', { file_path: file, old_string: 'one', new_string: 'two' }, { filePath: file, success: true })
    expect(getBashOutput(mcpOutputId(sid, 'write:*'))).not.toBeNull()
  })

  it('leaves an unrelated session served', async () => {
    mkdirSync(join(project, 'sub'), { recursive: true })
    const sidA = `mcpe-${Date.now()}-h`
    const sidB = `mcpe-${Date.now()}-i`
    await readViaMcp(sidA)
    await readViaMcp(sidB)
    await post(sidA, 'Edit', { file_path: file, old_string: 'one', new_string: 'two' }, { filePath: file, success: true })
    expect(await readViaMcp(sidB)).toMatch(DENIED)
  })
})
