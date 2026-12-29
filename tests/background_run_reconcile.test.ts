/** A command run in the background asks for one reconcile of its folder when a poll shows it ended, not when it starts: the files were not written at launch. PROVENANCE: the Claude Code launch answer key `backgroundTaskId` is FORMAT-DERIVED from src/hooks_bash_post.ts (movedToBackground) and tests/bash_background_read_taken_back.test.ts; the poll answers, `status` on BashOutput and `task.status` on TaskOutput, are FORMAT-DERIVED from tests/hooks_poll_output.test.ts and src/hooks_taskoutput.ts (extractTaskOutputText); Copilot CLI's read_bash poll envelope (`shellId` mirrored to `bash_id`, no status) is FORMAT-DERIVED from src/bridges/copilot_cli.ts. The commands are HAND-DERIVED and synthetic. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

// dataDir() points at a per-file temp dir so the reconcile-request file and the blob store the hooks write never touch a real one.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-bg-reconcile-config-test.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-bg-reconcile-data-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { postBashOutputHandler } from '../src/hooks_bashoutput.js'
import { postTaskOutputHandler } from '../src/hooks_taskoutput.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue } from '../src/hooks_index.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'

const SESSION = 'bg-reconcile-session'

function reconcileRequests(): string[] {
  try {
    return parseReconcileRequests(readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8')).map((d) => foldPath(normalizePath(d)))
  } catch {
    return []
  }
}

function clearRequests(): void {
  rmSync(reconcileRequestPathFor(_testDataDir), { force: true })
}

/** The launch of a background command in Claude Code's shape: the answer carries the id a poll will name. */
function launch(command: string, cwd: string, id: string): HookEvent {
  const toolInput = { command, run_in_background: true }
  const raw = { tool_name: 'Bash', tool_input: toolInput, tool_response: { stdout: '', stderr: '', backgroundTaskId: id }, cwd }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: SESSION, raw })
}

function bashPoll(id: string, response: Record<string, unknown>): HookEvent {
  const toolInput = { bash_id: id }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'BashOutput', toolInput, sessionId: SESSION, raw: { tool_name: 'BashOutput', tool_input: toolInput, tool_response: response } })
}

function taskPoll(id: string, task: Record<string, unknown>): HookEvent {
  const toolInput = { task_id: id }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'TaskOutput', toolInput, sessionId: SESSION, raw: { tool_name: 'TaskOutput', tool_input: toolInput, tool_response: { retrieval_status: 'success', task } } })
}

const dirs: string[] = []
function repo(): string {
  const dir = gitRepoWithCommit()
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  clearRequests()
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('a background command that writes files is reconciled once, when a poll shows it ended', () => {
  it('BashOutput: a generator in the background, then a poll that shows it ended, leaves one request for its folder', async () => {
    const dir = repo()
    await postBashHandler(launch('node gen.js', dir, 'bg-1'))
    clearRequests()
    await postBashOutputHandler(bashPoll('bg-1', { stdout: 'working', status: 'running' }))
    expect(reconcileRequests(), 'a poll of a command still running asks for nothing').toEqual([])
    await postBashOutputHandler(bashPoll('bg-1', { stdout: 'done', status: 'completed', exitCode: 0 }))
    expect(reconcileRequests(), 'the ended poll asks once').toEqual([foldPath(normalizePath(dir))])
    clearRequests()
    await postBashOutputHandler(bashPoll('bg-1', { stdout: 'done', status: 'completed', exitCode: 0 }))
    expect(reconcileRequests(), 'a second poll of the same command asks for nothing').toEqual([])
  })

  it('TaskOutput: the same, through the task status', async () => {
    const dir = repo()
    await postBashHandler(launch('node gen.js', dir, 'bg-2'))
    clearRequests()
    await postTaskOutputHandler(taskPoll('bg-2', { task_id: 'bg-2', status: 'running', output: 'working' }))
    expect(reconcileRequests()).toEqual([])
    await postTaskOutputHandler(taskPoll('bg-2', { task_id: 'bg-2', status: 'completed', output: 'done' }))
    expect(reconcileRequests()).toEqual([foldPath(normalizePath(dir))])
  })

  it('a read-only command in the background leaves nothing when it ends', async () => {
    const dir = repo()
    await postBashHandler(launch('ls', dir, 'bg-3'))
    clearRequests()
    await postBashOutputHandler(bashPoll('bg-3', { stdout: 'a', status: 'completed', exitCode: 0 }))
    expect(reconcileRequests()).toEqual([])
  })

  it('an id no launch noted, and a status that is not an ended one, leave nothing', async () => {
    const dir = repo()
    await postBashOutputHandler(bashPoll('never-launched', { stdout: 'x', status: 'completed' }))
    await postBashHandler(launch('node gen.js', dir, 'bg-4'))
    clearRequests()
    await postBashOutputHandler(bashPoll('bg-4', { stdout: 'x', status: 'unknown-status' }))
    await postBashOutputHandler(bashPoll('bg-4', { stdout: 'x' }))
    expect(reconcileRequests()).toEqual([])
  })

  it('Copilot CLI: its read_bash poll names no status, so a poll asks for nothing as before', async () => {
    const dir = repo()
    const toolInput = { command: 'node gen.js', description: 'run', mode: 'async', shellId: 'cp-1' }
    await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: SESSION, raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: { resultType: 'success', textResultForLlm: 'started' }, cwd: dir, _tg_harness: 'copilot_cli' } }))
    clearRequests()
    const pollInput = { shellId: 'cp-1', bash_id: 'cp-1', delay: 5 }
    await postBashOutputHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'BashOutput', toolInput: pollInput, sessionId: SESSION, raw: { tool_name: 'BashOutput', tool_input: pollInput, tool_response: { resultType: 'success', textResultForLlm: 'done\n<shellId: cp-1 completed with exit code 0>' }, _tg_harness: 'copilot_cli' } }))
    expect(reconcileRequests()).toEqual([])
  })
})
