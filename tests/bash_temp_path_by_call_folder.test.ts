// A relative path in a shell read is a temp file or a project file by the folder the command ran in (the event's working folder joined with a leading `cd`), not by the folder the hook process sits in. The long-lived hook server's process folder is whatever its client had, so the two can lie on opposite sides of the temp line. Both directions are pinned for Claude Code and Copilot CLI, in the pre and the post hook. Fixture provenance: the PreToolUse and PostToolUse payload keys (`cwd`, `tool_name`, `tool_input.command`, `tool_response.stdout`) and the Copilot `_tg_harness` marker are FORMAT-DERIVED from tests/bash_cd_prefixed_read_session_key.test.ts and tests/copilot_async_shell_call.test.ts. The file bodies are HAND-DERIVED line text sized past the read-hint and collapse floors.
import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { isTempPath, withCallFolder, setCallFolder } from '../src/bash_extractors.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { warmTreeSitterForShellRead } from '../src/hooks_tree_sitter_warm.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import * as treeSitterFold from '../src/tree_sitter_fold.js'

const REPO = normalizePath(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
const BODY = Array.from({ length: 400 }, (_, i) => `line ${i}: ${'x'.repeat(60)}`).join('\n')
const processFolder = process.cwd()
const scratch: string[] = []

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(processFolder)
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function tempFolder(): string {
  const dir = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-call-folder-')))
  scratch.push(dir)
  fs.writeFileSync(path.join(dir, 'notes.md'), BODY)
  return dir
}

type Harness = 'claude_code' | 'copilot_cli'

function bashEvent(harness: Harness, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use', sid: string): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command }, ...(harness === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}) }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout: BODY, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

const sessionId = (): string => `s-call-folder-${process.pid}-${Math.random().toString(36).slice(2)}`

describe.each<Harness>(['claude_code', 'copilot_cli'])('relative path judged by the call folder (%s)', (harness) => {
  it('pre hook: a project file named relatively is not temp when only the process folder is', () => {
    const tmp = tempFolder()
    process.chdir(tmp)
    const out = preBashHandler(bashEvent(harness, REPO, 'cat README.md', 'pre_tool_use', sessionId()))
    expect(out.hookType).not.toBe('pass')
  })

  it('pre hook: a scratch file named relatively is temp when only the process folder is a project', () => {
    const tmp = tempFolder()
    process.chdir(REPO)
    const out = preBashHandler(bashEvent(harness, tmp, 'cat notes.md', 'pre_tool_use', sessionId()))
    expect(out.hookType).toBe('pass')
  })

  it('pre hook: a leading cd into a scratch folder makes the relative path temp', () => {
    const tmp = tempFolder()
    process.chdir(REPO)
    const out = preBashHandler(bashEvent(harness, REPO, `cd ${tmp} && cat notes.md`, 'pre_tool_use', sessionId()))
    expect(out.hookType).toBe('pass')
  })

  it('pre hook: an absolute project path stays a project file and an absolute scratch path stays temp', () => {
    const tmp = tempFolder()
    process.chdir(tmp)
    expect(preBashHandler(bashEvent(harness, tmp, `cat ${REPO}/README.md`, 'pre_tool_use', sessionId())).hookType).not.toBe('pass')
    process.chdir(REPO)
    expect(preBashHandler(bashEvent(harness, REPO, `cat ${tmp}/notes.md`, 'pre_tool_use', sessionId())).hookType).toBe('pass')
  })

  it('post hook: a relative project file read twice is collapsed though the process folder is temp', async () => {
    const tmp = tempFolder()
    process.chdir(tmp)
    const sid = sessionId()
    const cmd = "sed -n '1,400p' README.md"
    await postBashHandler(bashEvent(harness, REPO, cmd, 'post_tool_use', sid))
    const second = await postBashHandler(bashEvent(harness, REPO, cmd, 'post_tool_use', sid))
    expect(second.hookType).toBe('rewriteOutput')
  })

  it('post hook: a relative scratch file read twice is not collapsed though the process folder is a project', async () => {
    const tmp = tempFolder()
    process.chdir(REPO)
    const sid = sessionId()
    const cmd = "sed -n '1,400p' notes.md"
    await postBashHandler(bashEvent(harness, tmp, cmd, 'post_tool_use', sid))
    const second = await postBashHandler(bashEvent(harness, tmp, cmd, 'post_tool_use', sid))
    expect(second.hookType).not.toBe('rewriteOutput')
  })

  it('post hook: the parser is loaded for a relative project source file though the process folder is temp', async () => {
    const load = vi.spyOn(treeSitterFold, 'loadTreeSitterFold').mockResolvedValue(undefined)
    process.chdir(tempFolder())
    await warmTreeSitterForShellRead(bashEvent(harness, REPO, 'cat src/util.ts', 'post_tool_use', sessionId()))
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('isTempPath with a call folder', () => {
  it('keeps today answer with no call folder and for absolute paths', () => {
    const tmp = tempFolder()
    expect(isTempPath(`${tmp}/notes.md`)).toBe(true)
    expect(isTempPath(`${REPO}/README.md`)).toBe(false)
    withCallFolder(() => {
      setCallFolder(REPO)
      expect(isTempPath(`${tmp}/notes.md`)).toBe(true)
      expect(isTempPath(`${REPO}/README.md`)).toBe(false)
    })
  })

  it('does not leak a call folder past its scope', () => {
    const tmp = tempFolder()
    process.chdir(REPO)
    withCallFolder(() => {
      setCallFolder(tmp)
      expect(isTempPath('notes.md')).toBe(true)
    })
    expect(isTempPath('notes.md')).toBe(false)
  })
})
