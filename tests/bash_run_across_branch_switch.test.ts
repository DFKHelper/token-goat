// A run that started before a branch switch and ended after it is not offered as current: the git state is read when the result is stored, so it would carry the new branch's mark. Provenance: HAND-DERIVED (file times set with utimes against a duration); `duration_ms` as a top-level field of a Claude Code Bash post event is CAPTURE (tests/fixtures/claude_code_2_1_281/bash_failure.json, PostToolUseFailure, and read_post_tool_use.json in claude_code_2_1_348); the captured Copilot CLI and Codex Bash events carry no duration.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { commandHashSync, getBashOutput, storeBashOutputResultSync, withRequestGitState } from '../src/bash_output_cache.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'

const COMMAND = 'git status --short'
const OUTPUT = ' M src/a.ts\n'.repeat(400)
const RUN_MS = 5000

let repo: string
let gitDir: string

function git(...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

/** Set the time of HEAD and its reflog, the two files a switch rewrites. */
function stampGit(msAgo: number): void {
  const when = new Date(Date.now() - msAgo)
  for (const name of ['HEAD', path.join('logs', 'HEAD')]) fs.utimesSync(path.join(gitDir, name), when, when)
}

/** Whether the pre hook, which hashes the command against the git state now, finds the stored output. */
function offeredAsCurrent(): boolean {
  return getBashOutput(commandHashSync(COMMAND, repo.replaceAll(path.sep, '/'))) !== null
}

beforeEach(() => {
  clearModuleCaches()
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-run-switch-'))
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'init')
  gitDir = path.join(repo, '.git')
})
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true })
})

describe('storing the result of a run', () => {
  const store = (startedMs: number | undefined): void => {
    withRequestGitState(() => storeBashOutputResultSync(COMMAND, OUTPUT, 0, repo.replaceAll(path.sep, '/')), undefined, false, startedMs)
  }

  it('does not offer a run that began before a switch as current', () => {
    stampGit(1000)
    store(Date.now() - RUN_MS)
    expect(offeredAsCurrent()).toBe(false)
  })

  it('keeps a run with no switch current', () => {
    stampGit(60_000)
    store(Date.now() - RUN_MS)
    expect(offeredAsCurrent()).toBe(true)
  })

  it('keeps a run with no duration as today, switch or not', () => {
    stampGit(1000)
    store(undefined)
    expect(offeredAsCurrent()).toBe(true)
  })
})

describe('the Bash post hook', () => {
  async function post(raw: Record<string, unknown>): Promise<void> {
    const cwd = repo.replaceAll(path.sep, '/')
    await postBashHandler(makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, sessionId: 's-switch', raw: { cwd, tool_name: 'Bash', tool_input: { command: COMMAND }, tool_response: OUTPUT, ...raw } }))
  }

  it('reads the duration of a Claude Code event: a switch during the run leaves no current result', async () => {
    stampGit(1000)
    await post({ duration_ms: RUN_MS })
    expect(offeredAsCurrent()).toBe(false)
  })

  it('keeps a run with the same duration and no switch current, so the row above is not vacuous', async () => {
    stampGit(60_000)
    await post({ duration_ms: RUN_MS })
    expect(offeredAsCurrent()).toBe(true)
  })

  it('keeps a host that reports no duration as today', async () => {
    stampGit(1000)
    await post({})
    expect(offeredAsCurrent()).toBe(true)
  })
})
