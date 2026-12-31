/** Call-streak advisories (src/call_streak.ts) driven through the real relay and the real handlers, so what is asserted is what a harness would receive: the batch hint on serial read-only calls, the zero-hit search brake, their resets and caps, their acted-on verdicts, and a denied call that never carries either line. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { translateCopilotPayload } from '../src/bridges/copilot_cli.js'
import { MAX_BATCH_HINTS_PER_SESSION, MAX_POLL_HINTS_PER_SESSION, MAX_SEARCH_BRAKES_PER_SESSION, SERIAL_GAP_MS } from '../src/call_streak.js'
import { DEFAULT_MAX_SECONDS } from '../src/cli_wait.js'
import { callStreakAfterFailure } from '../src/call_streak.js'
import type { HookEvent } from '../src/hook_registry.js'
import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { isHintCategory } from '../src/hint_stats.js'
import { relayInProcess } from '../src/relay.js'
import { sessionSidecarPath } from '../src/session_store.js'
import { pinClockAndWindow, releaseClockAndWindow } from './helpers/quiet_hours.js'

const BATCH_MARK = 'reads/searches in a row each waited a full turn'
const BRAKE_MARK = 'searches in a row found nothing'
const BRAKE_LINE = '[token-goat] 3 searches in a row found nothing. Search by meaning instead of guessing literals: `token-goat answer "<question>"` or `token-goat semantic "<description>"`.'

// CAPTURE: Claude Code, C:/Users/<user>/AppData/Local/Temp/tg_capture/events_run1.jsonl. Three Greps issued in one assistant message ran pre,post,pre,post,pre,post at these epoch ms, then the next message's Grep pre came 2,442 ms after the previous post.
const T0 = 1790231703231
const CAPTURED_BATCH = [
  { pre: T0, post: T0 + 136 },
  { pre: T0 + 140, post: T0 + 271 },
  { pre: T0 + 457, post: T0 + 576 },
] as const
const CAPTURED_NEXT_TURN = { pre: T0 + 3018, post: T0 + 3150 } as const
const SERIAL_STEP = CAPTURED_NEXT_TURN.pre - CAPTURED_BATCH[2].post
const POST_AFTER = 136

interface Ctx {
  session_id: string
  prompt_id: string
  cwd: string
}

let project: string
let seq = 0
const savedEnv: Record<string, string | undefined> = {}

function newSession(): Ctx {
  seq += 1
  // CAPTURE: prompt_id from events_run1.jsonl; the session id is unique per test so no two tests share a sidecar or ledger rows.
  return { session_id: `streak-${seq}-${Math.random().toString(36).slice(2, 10)}`, prompt_id: 'a5d4b644-942c-4453-ad2e-8cb4ea1ca6cd', cwd: project }
}

function base(ctx: Ctx, hookEventName: string, toolName: string, toolUseId: string): Record<string, unknown> {
  return { session_id: ctx.session_id, cwd: ctx.cwd, prompt_id: ctx.prompt_id, permission_mode: 'bypassPermissions', hook_event_name: hookEventName, tool_name: toolName, tool_use_id: toolUseId }
}

// CAPTURE: PreToolUse Grep, events_run1.jsonl line 1 (session_id, cwd, pattern and tool_use_id substituted; transcript_path dropped).
function grepPre(ctx: Ctx, pattern: string, path = 'src'): Record<string, unknown> {
  return { ...base(ctx, 'PreToolUse', 'Grep', `toolu_${pattern}`), tool_input: { pattern, path } }
}

// FORMAT-DERIVED: Claude Code's Read tool_input key `file_path`, as src/hooks_read.ts reads it; call_streak.ts only looks at the tool name.
function readPre(ctx: Ctx, filePath: string): Record<string, unknown> {
  return { ...base(ctx, 'PreToolUse', 'Read', 'toolu_read'), tool_input: { file_path: filePath } }
}

// CAPTURE: PostToolUse Grep, events_run1.jsonl line 2 (one file matched) and line 8 (`delta`, nothing matched: `filenames: []`, `numFiles: 0`, `totalFiles: 0`).
function grepPost(ctx: Ctx, pattern: string, numFiles: number): Record<string, unknown> {
  const filenames = numFiles === 0 ? [] : ['src\\a.ts']
  return { ...base(ctx, 'PostToolUse', 'Grep', `toolu_${pattern}`), tool_input: { pattern, path: 'src' }, tool_response: { mode: 'files_with_matches', filenames, numFiles, totalFiles: numFiles }, duration_ms: 45 }
}

// CAPTURE: PreToolUse / PostToolUse Glob, events_run1.jsonl lines 13-14: nothing matched.
function globPre(ctx: Ctx): Record<string, unknown> {
  return { ...base(ctx, 'PreToolUse', 'Glob', 'toolu_glob'), tool_input: { pattern: 'src/*.py' } }
}
function globMissPost(ctx: Ctx): Record<string, unknown> {
  return { ...base(ctx, 'PostToolUse', 'Glob', 'toolu_glob'), tool_input: { pattern: 'src/*.py' }, tool_response: { filenames: [], durationMs: 31, numFiles: 0, truncated: false, totalMatches: 0, countIsComplete: true }, duration_ms: 31 }
}

// CAPTURE: the Bash PreToolUse / PostToolUseFailure envelope is events_run1.jsonl lines 11-12 (`is_interrupt`, `duration_ms`, `error`). The command and the bare `Exit code 1` error are CAPTURE too, from a real Claude Code transcript: C--Projects-coracrea-website/e2cc87d1-b0a9-4f05-b132-40438b48d4d6.jsonl, tool_use_id toolu_0114jG1aWgk9WPyd8ym3qjAL, one of 313 bare `Exit code 1` results in the local corpus.
const GREP_MISS_COMMAND = 'grep -n "isUsableInstant(action.ts)" scripts/lib/geo-bid-modifier-action.js'
function bashPre(ctx: Ctx, command: string): Record<string, unknown> {
  return { ...base(ctx, 'PreToolUse', 'Bash', 'toolu_bash'), tool_input: { command, description: 'Search' } }
}
function bashGrepMissFailure(ctx: Ctx, command = GREP_MISS_COMMAND): Record<string, unknown> {
  return { ...base(ctx, 'PostToolUseFailure', 'Bash', 'toolu_bash'), tool_input: { command, description: 'Search' }, error: 'Exit code 1', is_interrupt: false, duration_ms: 120 }
}

// FORMAT-DERIVED: Claude Code's Edit tool_input keys (`file_path`, `old_string`, `new_string`) as src/hooks_edit.ts reads them; call_streak.ts only looks at the tool name. The file sits under the OS temp dir so the Edit post handler neither queues a reindex nor starts a worker.
function editPre(ctx: Ctx): Record<string, unknown> {
  return { ...base(ctx, 'PreToolUse', 'Edit', 'toolu_edit'), tool_input: { file_path: join(project, 'src', 'a.ts'), old_string: 'alpha', new_string: 'alpha2' } }
}
function editPost(ctx: Ctx): Record<string, unknown> {
  return { ...editPre(ctx), hook_event_name: 'PostToolUse', tool_response: { filePath: join(project, 'src', 'a.ts'), oldString: 'alpha', newString: 'alpha2' } }
}

async function at(ms: number, eventName: string, payload: Record<string, unknown>): Promise<string> {
  vi.setSystemTime(ms)
  return relayInProcess(eventName, payload)
}

/** The text a harness would show the model for one hook answer, or '' when it adds none. */
function contextOf(emitted: string): string {
  const parsed = JSON.parse(emitted) as { hookSpecificOutput?: { additionalContext?: string } }
  return parsed.hookSpecificOutput?.additionalContext ?? ''
}

/** One serial Grep round trip (pre at `t`, post shortly after); returns the pre's context and the time the next serial call would start. */
async function serialGrep(ctx: Ctx, t: number, pattern: string, numFiles = 1): Promise<{ pre: string; post: string; next: number }> {
  const pre = contextOf(await at(t, 'pre_tool_use', grepPre(ctx, pattern)))
  const post = contextOf(await at(t + POST_AFTER, 'post_tool_use', grepPost(ctx, pattern, numFiles)))
  return { pre, post, next: t + POST_AFTER + SERIAL_STEP }
}

async function edit(ctx: Ctx, t: number): Promise<number> {
  await at(t, 'pre_tool_use', editPre(ctx))
  await at(t + 50, 'post_tool_use', editPost(ctx))
  return t + 50 + SERIAL_STEP
}

function emissions(ctx: Ctx, category: string): Array<{ acted_on: number | null; resolved: number; observable: number }> {
  return getDb(globalDbPath()).prepare('SELECT acted_on, resolved, observable FROM hint_emissions WHERE session_id = ? AND category = ? ORDER BY id').all(ctx.session_id, category) as Array<{ acted_on: number | null; resolved: number; observable: number }>
}

beforeEach(() => {
  // No clearModuleCaches here: it empties the hook registry that relay.ts's imports filled once, and every handler (the deny, the failure handler, the dedup note) would silently stop running. The wire forms asserted here are Claude Code's; the relay also seeds CLAUDE_CODE_SESSION_ID, which is put back afterwards.
  for (const key of ['TOKEN_GOAT_HARNESS_OVERRIDE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT']) savedEnv[key] = process.env[key]
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  // A host that passes its own flags where token-goat cannot see them (the accepted limit in docs/security.md); a terminal session would need a readable claude process, which a streak test has no use for.
  process.env['CLAUDE_CODE_ENTRYPOINT'] = 'claude-vscode'
  project = mkdtempSync(join(tmpdir(), 'tg-call-streak-'))
  mkdirSync(join(project, 'src'))
  writeFileSync(join(project, 'src', 'a.ts'), 'export const alpha = 1\n')
})

afterEach(() => {
  vi.useRealTimers()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(project, { recursive: true, force: true })
})

describe('call streak through the real relay (clock pinned to captured timings)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  it('the captured gaps sit on either side of the threshold', () => {
    const sameMessage = CAPTURED_BATCH.slice(1).map((c, i) => c.pre - CAPTURED_BATCH[i]!.post)
    expect(sameMessage).toEqual([4, 186])
    expect(Math.max(...sameMessage)).toBeLessThan(SERIAL_GAP_MS)
    expect(SERIAL_STEP).toBe(2442)
    expect(SERIAL_STEP).toBeGreaterThan(SERIAL_GAP_MS)
  })

  it('three serial Greps get the batch hint on the third pre, and only there', async () => {
    const ctx = newSession()
    const first = await serialGrep(ctx, T0, 'alpha')
    const second = await serialGrep(ctx, first.next, 'beta')
    const third = await serialGrep(ctx, second.next, 'gamma')
    expect([first.pre, first.post, second.pre, second.post, third.post].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toBe('[token-goat] 3 reads/searches in a row each waited a full turn. Issue independent reads and searches together in one message.')
  })

  // HAND-DERIVED: a successful Bash post with stdout set; searchResultCount reads it as one hit.
  const bashPost = (ctx: Ctx, command: string): Record<string, unknown> => ({ ...base(ctx, 'PostToolUse', 'Bash', 'toolu_bash'), tool_input: { command, description: 'Search' }, tool_response: { stdout: 'src/a.ts:1:export const alpha = 1', stderr: '' }, duration_ms: 40 })
  // One serial Bash read (pre at `t`, successful post after): returns the pre context and next start.
  const serialBash = async (ctx: Ctx, t: number, command: string): Promise<{ pre: string; next: number }> => {
    const pre = contextOf(await at(t, 'pre_tool_use', bashPre(ctx, command)))
    await at(t + POST_AFTER, 'post_tool_use', bashPost(ctx, command))
    return { pre, next: t + POST_AFTER + SERIAL_STEP }
  }

  it('three serial single-segment shell reads (rg, ls, fd) get the batch hint on the third pre, and only there', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'ls src')
    const third = await serialBash(ctx, second.next, 'fd alpha src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a pipeline and an && chain of read-only stages (search, head, ls, fd): one serial read, not two.
  it('a chain of read-only stages counts as one serial read and gets the batch hint on the third', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src | head -n 3')
    const second = await serialBash(ctx, first.next, 'ls src && rg beta src')
    const third = await serialBash(ctx, second.next, 'fd alpha src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain('[token-goat] 3 reads/searches in a row each waited a full turn.')
  })

  // HAND-DERIVED: `token-goat search` is a read-only search, as `token-goat symbol` and `answer` already are: a run of them is a serial read.
  it('three serial token-goat search calls get the batch hint on the third pre, and only there', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'token-goat search foo')
    const second = await serialBash(ctx, first.next, 'token-goat search bar')
    const third = await serialBash(ctx, second.next, 'token-goat search baz')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a token-goat search piped to head, and one chained with a read, are read-only stages: one serial read each.
  it('a token-goat search chained with a read counts as one serial read', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'token-goat search foo | head -n 3')
    const second = await serialBash(ctx, first.next, 'ls src && token-goat search bar')
    const third = await serialBash(ctx, second.next, 'fd alpha src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a token-goat search whose output is redirected to a file writes, so it breaks the run like any other write.
  it('a token-goat search redirected to a file is a write: it breaks the run', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'token-goat search foo > out.txt')
    const third = await serialBash(ctx, second.next, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: shell command shapes an agent writes for a read (sed -n ranges, head/tail/cat, search flags, pipes, cd prefixes, stderr redirects, token-goat reads) against what the shell does; each row is three serial calls of one shape.
  it.each([
    ['sed -n a quoted range of one file', "sed -n '1,40p' src/a.ts"],
    ['grep then sed -n over two files (the dogfood chain)', "grep -n a src/a.ts; sed -n '1,40p' src/b.ts"],
    ['sed -n a quoted range followed by a pipe into head', "sed -n '1,200p' src/a.ts | head -n 20"],
    ['head of a file', 'head -n 20 src/a.ts'],
    ['tail of a file piped into wc', 'tail -n 20 src/a.ts | wc -l'],
    ['cat of a file', 'cat src/a.ts'],
    ['rg with flags into head', 'rg -n --type ts alpha src | head -n 5'],
    ['grep with flags and stderr to the null device', 'grep -rn alpha src 2>/dev/null | head -n 20'],
    ['rg with stderr merged into a pipe into wc', 'rg alpha src 2>&1 | wc -l'],
    ['cd prefix then a read', 'cd src && rg alpha .'],
    ['cd prefix then a grep and a sed window', "cd src && grep -n alpha a.ts; sed -n '1,40p' b.ts"],
    ['a token-goat read in the chain', 'token-goat read src/a.ts alpha; rg beta src'],
    ['git show piped into head', 'git show HEAD:src/a.ts | head -n 5'],
    ['ls piped into head', 'ls src | head -n 3'],
  ])('a read-only chain with %s gets the batch hint on the third serial call', async (_shape, command) => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, command)
    const second = await serialBash(ctx, first.next, command)
    const third = await serialBash(ctx, second.next, command)
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a chain that writes a file, edits in place, or tees is a mutating call, so the run never reaches the hint.
  it.each([
    ['a redirect of search output to a file', 'rg alpha src > out.txt; cat out.txt'],
    ['a redirect of a sed window to a file', "sed -n '1,40p' src/a.ts > window.txt"],
    ['a tee of a pipeline', 'rg alpha src | tee found.txt'],
    ['sed in place', "sed -i 's/alpha/beta/' src/a.ts"],
    ['a cat piped into tee', 'cat src/a.ts | tee copy.ts'],
    ['a cd prefix then a sed in place', "cd src && sed -i 's/alpha/beta/' a.ts; sed -n '1,40p' b.ts"],
  ])('a chain with %s is never read-only and never hints', async (_shape, command) => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, command)
    const second = await serialBash(ctx, first.next, command)
    const third = await serialBash(ctx, second.next, command)
    expect([first.pre, second.pre, third.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: `npm test` after `&&` is a mutating stage, so the whole chain is mutating and breaks the run.
  it('a chain with a mutating stage is not a read: it breaks the run and never hints', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'rg alpha src && npm test')
    const third = await serialBash(ctx, second.next, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: xargs runs the command its input names, which the classifier cannot read: not a read.
  it('a pipe into xargs is not a read: it breaks the run and never hints', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'rg -l foo src | xargs sed -n 1,5p')
    const third = await serialBash(ctx, second.next, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a write redirect or a command substitution makes the whole chain mutating, whichever stage holds it.
  it.each([['rg alpha src | head -n 3 > out.txt'], ['rg alpha $(ls src)']])('%s is mutating: it breaks the run', async (command) => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, command)
    const third = await serialBash(ctx, second.next, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: an echo label before a search and a trailing echo after one; the search is the read in each chain.
  it('echo and printf stages are neutral inside a read chain', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'echo ===; rg alpha src')
    const second = await serialBash(ctx, first.next, 'rg beta src && echo done')
    const third = await serialBash(ctx, second.next, 'printf x; fd alpha src')
    expect(third.pre).toContain('[token-goat] 3 reads/searches in a row each waited a full turn.')
  })

  // HAND-DERIVED: a chain of only echo and printf stages reads nothing, so it breaks the run rather than counting.
  it('a chain of only echo or printf stages is not a read and breaks the run', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'rg beta src')
    const third = await serialBash(ctx, second.next, 'echo one; printf two')
    const fourth = await serialBash(ctx, third.next, 'rg gamma src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: git status, git log and git show read the repository and write nothing, so each counts as a read.
  it('git status, log and show count as read-only looks', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'git status --short')
    const second = await serialBash(ctx, first.next, 'git log --oneline -n 3')
    const third = await serialBash(ctx, second.next, 'git show HEAD --stat')
    expect(third.pre).toContain('[token-goat] 3 reads/searches in a row each waited a full turn.')
  })

  // HAND-DERIVED: git's --output option writes the log or diff to a file, so that call is a write and breaks the run.
  it.each([['git log --output=out.txt -n 3'], ['git diff --output out.txt HEAD~1']])('%s writes a file: it breaks the run', async (command) => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, command)
    const third = await serialBash(ctx, second.next, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: the per-session cap holds for chains as for single reads: three runs of chained reads, each ended by an edit.
  it('the batch hint cap still stops after two hints when the reads are chains', async () => {
    const ctx = newSession()
    const pres: string[] = []
    let t = T0
    for (let run = 0; run < 3; run += 1) {
      for (const command of ['rg alpha src | head -n 3', 'ls src && fd alpha src', 'rg beta src']) {
        const read = await serialBash(ctx, t, command)
        pres.push(read.pre)
        t = read.next
      }
      t = await edit(ctx, t)
    }
    expect(pres.filter((pre) => pre.includes(BATCH_MARK))).toHaveLength(MAX_BATCH_HINTS_PER_SESSION)
    expect(pres[8]).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: Copilot CLI sends toolName `bash` with `command` in toolArgs; translateCopilotPayload maps it to Bash.
  const copilotBash = async (ctx: Ctx, t: number, command: string): Promise<{ pre: string; next: number }> => {
    const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'bash', tool_input: { command } })
    expect(translated.tool_name).toBe('Bash')
    const pre = contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', translated.tool_name, 'toolu_bash'), tool_input: translated.tool_input }))
    await at(t + POST_AFTER, 'post_tool_use', bashPost(ctx, command))
    return { pre, next: t + POST_AFTER + SERIAL_STEP }
  }

  it('a Copilot CLI chain of read-only stages counts as one serial read', async () => {
    const ctx = newSession()
    const first = await copilotBash(ctx, T0, 'rg alpha src | head -n 3')
    const second = await copilotBash(ctx, first.next, 'ls src && rg beta src')
    const third = await copilotBash(ctx, second.next, 'fd alpha src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain('[token-goat] 3 reads/searches in a row each waited a full turn.')
  })

  // HAND-DERIVED: Claude Code's PowerShell tool sends toolName `PowerShell` with `command` in tool_input; a lone log look in it polls like a Bash one.
  it('a Claude Code PowerShell grep of a Windows log path gets the wait hint on the second look', async () => {
    const ctx = newSession()
    const pwsh = async (t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command } }))
    const first = await pwsh(T0, 'grep -i ERROR C:\\logs\\build.log')
    const second = await pwsh(T0 + SERIAL_STEP, 'grep -i ERROR C:\\logs\\build.log')
    expect(first).not.toContain('Second look')
    expect(second).toContain('Second look at')
  })

  // HAND-DERIVED: a PowerShell call that is not a lone log look stays mutating, so a repeated Get-ChildItem never reaches the poll hint.
  it('a Claude Code PowerShell listing repeated twice gets no wait hint', async () => {
    const ctx = newSession()
    const pwsh = async (t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command } }))
    await pwsh(T0, 'Get-ChildItem C:\\logs')
    const second = await pwsh(T0 + SERIAL_STEP, 'Get-ChildItem C:\\logs')
    expect(second).not.toContain('Second look')
  })

  // HAND-DERIVED: a Windows backslash path is a plain word in PowerShell, so a Copilot CLI call run there polls it; the platform stub makes shellOfEvent answer PowerShell.
  it('a Copilot CLI grep on a Windows backslash path waits on Windows, where PowerShell reads it plainly', async () => {
    const ctx = newSession()
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const first = await copilotBash(ctx, T0, 'grep -i ERROR C:\\logs\\build.log')
      const second = await copilotBash(ctx, first.next, 'grep -i ERROR C:\\logs\\build.log')
      expect(second.pre).toContain('Second look at')
    } finally {
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    }
  })

  // HAND-DERIVED: PowerShell starts a second statement at a line break, `;`, `&`, `$(` or `{`; a repeat of a call with that write is never a look, and a trimmed one-line look still polls.
  const PS_LOG = 'C:/logs/build.log'
  const PS_WRITE_SEPARATORS = ['\n', '\r\n', '\r', '; ', ' & ']
  const psWriteCalls = [
    ...PS_WRITE_SEPARATORS.map((sep) => `Get-Content ${PS_LOG} -Tail 5${sep}Clear-Content ${PS_LOG}`),
    ...PS_WRITE_SEPARATORS.map((sep) => `Select-String ERROR ${PS_LOG}${sep}Clear-Content -Path ${PS_LOG} | Select-Object -Last 5`),
    // A Select-String with no pattern reads the write's verb as its pattern and `-Path` as its path: a valid look unless the separator splits it.
    ...PS_WRITE_SEPARATORS.map((sep) => `Select-String${sep}Clear-Content -Path ${PS_LOG} | Select-Object -Last 5`),
    ...PS_WRITE_SEPARATORS.map((sep) => `Select-String${sep}Clear-Content -Path ${PS_LOG}`),
    `Get-Content ${PS_LOG} -Tail 5 $(Clear-Content ${PS_LOG})`,
    `Get-Content ${PS_LOG} -Tail 5 {Clear-Content ${PS_LOG}}`,
  ]
  it.each(psWriteCalls)('Claude Code PowerShell: a write in %j is never a look, so a repeat gets no wait hint', async (command) => {
    const ctx = newSession()
    const pwsh = async (t: number, cmd: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command: cmd } }))
    await pwsh(T0, command)
    expect(await pwsh(T0 + SERIAL_STEP, command)).not.toContain('Second look')
  })
  it.each(psWriteCalls)('Copilot CLI on Windows: a write in %j is never a look, so a repeat gets no wait hint', async (command) => {
    const ctx = newSession()
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const first = await copilotBash(ctx, T0, command)
      const second = await copilotBash(ctx, first.next, command)
      expect(second.pre).not.toContain('Second look')
    } finally {
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    }
  })
  it('a trimmed one-line PowerShell look still gets the wait hint on the second look', async () => {
    const ctx = newSession()
    const pwsh = async (t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command } }))
    const look = `Select-String ERROR ${PS_LOG} | Select-Object -Last 5`
    await pwsh(T0, look)
    expect(await pwsh(T0 + SERIAL_STEP, look)).toContain('Second look at')
  })

  // HAND-DERIVED: a POSIX shell reads a backslash as an escape, so the same text is not a plain path there and does not poll.
  it('a Copilot CLI grep on a backslash path does not poll on a POSIX host', async () => {
    const ctx = newSession()
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      const first = await copilotBash(ctx, T0, 'grep -i ERROR C:\\logs\\build.log')
      const second = await copilotBash(ctx, first.next, 'grep -i ERROR C:\\logs\\build.log')
      expect(second.pre).not.toContain('Second look')
    } finally {
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    }
  })

  // HAND-DERIVED: Claude Code's Bash tool runs the command in a POSIX shell, so a backslash path is never a plain look there.
  it('a Claude Code grep on a backslash path does not poll', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'grep -i ERROR C:\\logs\\build.log')
    const second = await serialBash(ctx, first.next, 'grep -i ERROR C:\\logs\\build.log')
    expect(second.pre).not.toContain('Second look')
  })

  // HAND-DERIVED: a cd prefix before a read-only stage is neutral, so the chain is one serial read, as on Claude Code.
  it('a Copilot CLI case-insensitive grep look waits without --for', async () => {
    const ctx = newSession()
    const first = await copilotBash(ctx, T0, 'grep -i ERROR build.log')
    const second = await copilotBash(ctx, first.next, 'grep -i ERROR build.log')
    expect(first.pre).not.toContain('Second look')
    expect(second.pre).toContain('Second look at build.log. Wait once instead, which ends when the file stops changing')
    expect(second.pre).not.toContain('--for "ERROR"')
  })

  it('a Copilot CLI cd prefix then a read counts as one serial read', async () => {
    const ctx = newSession()
    const first = await copilotBash(ctx, T0, 'rg alpha src')
    const second = await copilotBash(ctx, first.next, 'cd src && rg alpha .')
    const third = await copilotBash(ctx, second.next, 'ls src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  // HAND-DERIVED: a sed in place makes the chain mutating, and xargs runs a command the classifier cannot read: both break the run.
  it.each([
    ['a sed in place', "sed -i 's/alpha/beta/' src/a.ts"],
    ['a cd prefix then a sed in place', "cd src && sed -i 's/alpha/beta/' a.ts; sed -n '1,40p' b.ts"],
    ['a pipe into xargs', 'rg -l foo src | xargs sed -n 1,5p'],
  ])('a Copilot CLI chain with %s is not a read and never hints', async (_shape, command) => {
    const ctx = newSession()
    const first = await copilotBash(ctx, T0, 'rg alpha src')
    const second = await copilotBash(ctx, first.next, command)
    const third = await copilotBash(ctx, second.next, 'rg beta src')
    const fourth = await copilotBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: in PowerShell a backslash is a path separator, so `C:\x\;` ends the listing and `Remove-Item` is a second, mutating stage; Copilot CLI runs this on Windows.
  it('a Copilot CLI PowerShell listing whose path ends in a backslash before ; is mutating, not a read', async () => {
    const ctx = newSession()
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const first = await copilotBash(ctx, T0, 'rg alpha src')
      const second = await copilotBash(ctx, first.next, 'ls C:\\x\\;Remove-Item y')
      const third = await copilotBash(ctx, second.next, 'rg beta src')
      const fourth = await copilotBash(ctx, third.next, 'ls src')
      expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
    } finally {
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    }
  })

  // HAND-DERIVED: a plain PowerShell write (Set-Content) in the PowerShell tool is mutating, so the serial run starts over.
  it('a Claude Code PowerShell write between serial reads breaks the run', async () => {
    const ctx = newSession()
    const pwsh = async (t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command } }))
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const write = await pwsh(first.next, 'Set-Content C:\\x\\build.log "done"')
    const third = await serialBash(ctx, first.next + SERIAL_STEP, 'rg beta src')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, write, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  it('an edit between serial shell reads breaks the run', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'rg alpha src')
    const second = await serialBash(ctx, first.next, 'ls src')
    const afterEdit = await edit(ctx, second.next)
    const third = await serialBash(ctx, afterEdit, 'wc -l src/a.ts')
    const fourth = await serialBash(ctx, third.next, 'rg beta src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  it('fd with an exec flag is not counted as a read-only call', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, 'fd alpha src -x echo')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  it('fd with --max-depth is a read-only call', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, 'fd --max-depth 2 foo')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  it('fd -maxdepth is not an exec cluster, so it is a read-only call', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, 'fd -maxdepth 2 foo')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  it.each([
    'ls $(rm -rf build)',
    'ls <(true)',
    'ls `rm -rf build`',
    'fd "-x" rm {}',
    "fd '-x' rm {}",
  ])('%s is not a read-only call', async (command) => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, command)
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  it('ls -la src is still a read-only call', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, 'ls -la src')
    expect([first.pre, second.pre].join('')).not.toContain(BATCH_MARK)
    expect(third.pre).toContain(BATCH_MARK)
  })

  it('fd -x rm is not a read-only call', async () => {
    const ctx = newSession()
    const first = await serialBash(ctx, T0, 'ls src')
    const second = await serialBash(ctx, first.next, 'wc -l src/a.ts')
    const third = await serialBash(ctx, second.next, 'fd -x rm')
    const fourth = await serialBash(ctx, third.next, 'ls src')
    expect([first.pre, second.pre, third.pre, fourth.pre].join('')).not.toContain(BATCH_MARK)
  })

  it('the batch hint stops after two per session', async () => {
    const ctx = newSession()
    const pres: string[] = []
    let t = T0
    for (let run = 0; run < 3; run += 1) {
      for (const command of ['rg alpha src', 'ls src', 'fd alpha src']) {
        const read = await serialBash(ctx, t, command)
        pres.push(read.pre)
        t = read.next
      }
      t = await edit(ctx, t)
    }
    expect(pres.filter((pre) => pre.includes(BATCH_MARK))).toHaveLength(MAX_BATCH_HINTS_PER_SESSION)
    expect(pres[8]).not.toContain(BATCH_MARK)
  })

  // HAND-DERIVED: `export X=1; rg foo` runs the same read-only search as `rg foo`; the post event is the captured failure envelope, whose only use here is to close each call.
  it.each([
    ['export X=1; rg foo', true],
    ['export X=1 && cd src && rg foo', true],
    ['export PATH=/tmp/x; rg foo', false],
  ])('counts %j as a serial read-only call: %s', async (command, hints) => {
    const ctx = newSession()
    let t = T0
    const pres: string[] = []
    for (let i = 0; i < 3; i += 1) {
      pres.push(contextOf(await at(t, 'pre_tool_use', bashPre(ctx, command))))
      await at(t + POST_AFTER, 'post_tool_use', bashGrepMissFailure(ctx, command))
      t += POST_AFTER + SERIAL_STEP
    }
    expect(pres[2]!.includes(BATCH_MARK)).toBe(hints)
  })

  it('replaying the captured run (three Greps in one message, then one more) never hints', async () => {
    const ctx = newSession()
    const seen: string[] = []
    for (const [i, c] of CAPTURED_BATCH.entries()) {
      seen.push(contextOf(await at(c.pre, 'pre_tool_use', grepPre(ctx, `p${i}`))))
      seen.push(contextOf(await at(c.post, 'post_tool_use', grepPost(ctx, `p${i}`, 1))))
    }
    seen.push(contextOf(await at(CAPTURED_NEXT_TURN.pre, 'pre_tool_use', grepPre(ctx, 'delta'))))
    seen.push(contextOf(await at(CAPTURED_NEXT_TURN.post, 'post_tool_use', grepPost(ctx, 'delta', 0))))
    expect(seen.join('\n')).not.toContain(BATCH_MARK)
  })

  it('a call issued while another read is still in flight counts as batched, not serial', async () => {
    const ctx = newSession()
    const t = (await serialGrep(ctx, T0, 'a')).next
    await at(t, 'pre_tool_use', grepPre(ctx, 'b'))
    // b's post has not arrived (calls run concurrently, or an async-detached post has not written yet), so c went out with b even though a's post is far behind.
    expect(contextOf(await at(t + SERIAL_STEP, 'pre_tool_use', grepPre(ctx, 'c')))).not.toContain(BATCH_MARK)
  })

  it('an Edit between serial reads starts the run over', async () => {
    const ctx = newSession()
    let t = (await serialGrep(ctx, T0, 'a')).next
    t = (await serialGrep(ctx, t, 'b')).next
    t = await edit(ctx, t)
    const afterEdit = await serialGrep(ctx, t, 'c')
    expect(afterEdit.pre).not.toContain(BATCH_MARK)
    const next = await serialGrep(ctx, afterEdit.next, 'd')
    const third = await serialGrep(ctx, next.next, 'e')
    expect(next.pre).not.toContain(BATCH_MARK)
    expect(third.pre, 'the count resumes from the Edit, so the third read after it hints').toContain(BATCH_MARK)
  })

  it('a new user prompt starts the run over', async () => {
    const ctx = newSession()
    let t = (await serialGrep(ctx, T0, 'a')).next
    t = (await serialGrep(ctx, t, 'b')).next
    const nextPrompt = { ...ctx, prompt_id: 'second-prompt' }
    expect((await serialGrep(nextPrompt, t, 'c')).pre).not.toContain(BATCH_MARK)
  })

  it('speaks once per run and at most MAX_BATCH_HINTS_PER_SESSION times per session', async () => {
    const ctx = newSession()
    let t = T0
    let shown = 0
    for (let run = 0; run < MAX_BATCH_HINTS_PER_SESSION + 1; run += 1) {
      const lines: string[] = []
      for (let i = 0; i < 5; i += 1) {
        const r = await serialGrep(ctx, t, `r${run}c${i}`)
        lines.push(r.pre, r.post)
        t = r.next
      }
      const count = lines.filter((l) => l.includes(BATCH_MARK)).length
      expect(count, `run ${run}: one line per run at most`).toBeLessThanOrEqual(1)
      shown += count
      t = await edit(ctx, t)
    }
    expect(shown).toBe(MAX_BATCH_HINTS_PER_SESSION)
  })

  it('a denied call carries no line and does not count: the next serial read is the one that hints', async () => {
    const ctx = newSession()
    let t = (await serialGrep(ctx, T0, 'a')).next
    t = (await serialGrep(ctx, t, 'b')).next
    // HAND-DERIVED: preReadHandlerInner (src/hooks_read.ts) denies a Read of a file under node_modules, and a Read is a read-only call the streak would otherwise count; a Grep there is no longer refused.
    const denied = await at(t, 'pre_tool_use', readPre(ctx, join(project, 'node_modules', 'left-pad', 'index.js')))
    const parsed = JSON.parse(denied) as { decision?: string; reason?: string }
    expect(parsed.decision, 'the trigger must really be a deny, or this proves nothing').toBe('block')
    expect(denied).not.toContain(BATCH_MARK)
    expect(denied).not.toContain(BRAKE_MARK)
    t += SERIAL_STEP
    expect((await serialGrep(ctx, t, 'd')).pre).toContain(BATCH_MARK)
  })

  it('Grep, Glob and a Bash grep that exits 1 (via the failure handler) make three misses and get the brake on the third', async () => {
    const ctx = newSession()
    const t = T0
    const outs: string[] = []
    outs.push(contextOf(await at(t, 'pre_tool_use', grepPre(ctx, 'delta'))))
    outs.push(contextOf(await at(t + 130, 'post_tool_use', grepPost(ctx, 'delta', 0))))
    outs.push(contextOf(await at(t + 134, 'pre_tool_use', globPre(ctx))))
    outs.push(contextOf(await at(t + 250, 'post_tool_use', globMissPost(ctx))))
    outs.push(contextOf(await at(t + 254, 'pre_tool_use', bashPre(ctx, GREP_MISS_COMMAND))))
    expect(outs.join('\n')).not.toContain(BRAKE_MARK)
    const failure = await at(t + 380, 'post_tool_use_failure', bashGrepMissFailure(ctx))
    expect(contextOf(failure)).toBe(BRAKE_LINE)
  })

  it('counts a Bash grep the pre-hook wrapped in token-goat compress, whose failure arrives carrying the wrapper', async () => {
    const ctx = newSession()
    const t = T0
    await at(t, 'pre_tool_use', grepPre(ctx, 'delta'))
    await at(t + 130, 'post_tool_use', grepPost(ctx, 'delta', 0))
    await at(t + 134, 'pre_tool_use', globPre(ctx))
    await at(t + 250, 'post_tool_use', globMissPost(ctx))
    // In default mode: bypassPermissions now wraps a command only when the hidden-rule check can read the claude process, and this test has none, so it would leave the grep alone.
    const pre = JSON.parse(await at(t + 254, 'pre_tool_use', { ...bashPre(ctx, GREP_MISS_COMMAND), permission_mode: 'default' })) as { hookSpecificOutput?: { updatedInput?: { command?: string } } }
    const wrapped = pre.hookSpecificOutput?.updatedInput?.command
    expect(wrapped, 'the pre-hook must really rewrite the grep, or this proves nothing').toMatch(/^token-goat compress /)
    // FORMAT-DERIVED: the post event carries the command that ran, which is the wrapper: postBashHandler (src/hooks_bash_post.ts) unwraps it for the same reason. `token-goat compress` exits 1 with a bare newline on no match (dogfooded against the built bundle), which is Claude Code's bare `Exit code 1`.
    const failure = await at(t + 380, 'post_tool_use_failure', bashGrepMissFailure(ctx, wrapped))
    expect(contextOf(failure)).toBe(BRAKE_LINE)
  })

  it('a search that finds something resets the miss count', async () => {
    const ctx = newSession()
    let t = T0
    const outs: string[] = []
    for (const [pattern, hits] of [['m1', 0], ['m2', 0], ['h1', 1], ['m3', 0], ['m4', 0]] as const) {
      const r = await serialGrep(ctx, t, pattern, hits)
      outs.push(r.pre, r.post)
      t = r.next
    }
    expect(outs.join('\n')).not.toContain(BRAKE_MARK)
    expect((await serialGrep(ctx, t, 'm5', 0)).post).toContain(BRAKE_MARK)
  })

  it('a token-goat search with no output is a miss for the brake; one that finds something resets the count', async () => {
    const ctx = newSession()
    const tokenGoatSearch = async (t: number, stdout: string): Promise<string> => {
      await at(t, 'pre_tool_use', bashPre(ctx, 'token-goat search foo'))
      const payload = { ...base(ctx, 'PostToolUse', 'Bash', 'toolu_bash'), tool_input: { command: 'token-goat search foo', description: 'Search' }, tool_response: { stdout, stderr: '' } }
      return contextOf(await at(t + POST_AFTER, 'post_tool_use', payload))
    }
    let t = T0
    const outs: string[] = []
    for (const stdout of ['', '', 'src/a.ts:1:alpha', '', '']) {
      outs.push(await tokenGoatSearch(t, stdout))
      t += POST_AFTER + SERIAL_STEP
    }
    expect(outs.join('\n')).not.toContain(BRAKE_MARK)
    expect(await tokenGoatSearch(t, '')).toContain(BRAKE_MARK)
  })

  it('a content-mode Grep that matched counts as a hit even though its numFiles is 0', async () => {
    const ctx = newSession()
    let t = (await serialGrep(ctx, T0, 'm1', 0)).next
    t = (await serialGrep(ctx, t, 'm2', 0)).next
    await at(t, 'pre_tool_use', grepPre(ctx, 'hit'))
    // FORMAT-DERIVED: Claude Code transcript `toolUseResult` for a content-mode Grep, whose `numFiles` stays 0 while `numLines` counts the matched lines.
    const contentHit = { ...base(ctx, 'PostToolUse', 'Grep', 'toolu_hit'), tool_input: { pattern: 'hit', path: 'src', output_mode: 'content' }, tool_response: { mode: 'content', numFiles: 0, filenames: [], content: 'src/a.ts:1:export const alpha = 1', numLines: 1 } }
    expect(contextOf(await at(t + POST_AFTER, 'post_tool_use', contentHit)), 'counted as a third miss').not.toContain(BRAKE_MARK)
    t += POST_AFTER + SERIAL_STEP
    expect((await serialGrep(ctx, t, 'm3', 0)).post).not.toContain(BRAKE_MARK)
  })

  it('the brake speaks at most MAX_SEARCH_BRAKES_PER_SESSION times per session', async () => {
    const ctx = newSession()
    let t = T0
    let shown = 0
    for (let streak = 0; streak < MAX_SEARCH_BRAKES_PER_SESSION + 1; streak += 1) {
      for (let i = 0; i < 4; i += 1) {
        const r = await serialGrep(ctx, t, `s${streak}m${i}`, 0)
        if (r.post.includes(BRAKE_MARK)) shown += 1
        t = r.next
      }
      t = (await serialGrep(ctx, t, `s${streak}hit`, 1)).next
    }
    expect(shown).toBe(MAX_SEARCH_BRAKES_PER_SESSION)
  })

  it('scores the batch hint acted on when the next turn batches its reads, and not when it stays serial', async () => {
    const acted = newSession()
    let t = T0
    for (const p of ['a', 'b', 'c']) t = (await serialGrep(acted, t, p)).next
    expect(emissions(acted, 'read_batch')).toEqual([{ acted_on: 0, resolved: 0, observable: 1 }])
    // CAPTURE timing: the next turn issues two Greps together, 4 ms apart.
    await at(t, 'pre_tool_use', grepPre(acted, 'd'))
    await at(t + POST_AFTER, 'post_tool_use', grepPost(acted, 'd', 1))
    await at(t + POST_AFTER + 4, 'pre_tool_use', grepPre(acted, 'e'))
    expect(emissions(acted, 'read_batch')).toEqual([{ acted_on: 1, resolved: 1, observable: 1 }])

    const ignored = newSession()
    let u = T0
    for (const p of ['a', 'b', 'c', 'd', 'e']) u = (await serialGrep(ignored, u, p)).next
    expect(emissions(ignored, 'read_batch')).toEqual([{ acted_on: 0, resolved: 1, observable: 1 }])
  })

  it('does not judge the batch hint on calls issued in the same message it was attached to', async () => {
    const ctx = newSession()
    let t = T0
    for (const p of ['a', 'b']) t = (await serialGrep(ctx, t, p)).next
    await at(t, 'pre_tool_use', grepPre(ctx, 'c'))
    await at(t + POST_AFTER, 'post_tool_use', grepPost(ctx, 'c', 1))
    // Batched with the hinted call: sent before the model could have read the hint.
    await at(t + POST_AFTER + 4, 'pre_tool_use', grepPre(ctx, 'd'))
    await at(t + POST_AFTER + 130, 'post_tool_use', grepPost(ctx, 'd', 1))
    expect(emissions(ctx, 'read_batch')).toEqual([{ acted_on: 0, resolved: 0, observable: 1 }])
    // The next turn opens with one read and batches the one after it: that turn, not d's, is the one judged.
    const next = t + POST_AFTER + 130 + SERIAL_STEP
    await at(next, 'pre_tool_use', grepPre(ctx, 'e'))
    expect(emissions(ctx, 'read_batch')).toEqual([{ acted_on: 0, resolved: 0, observable: 1 }])
    await at(next + 4, 'pre_tool_use', grepPre(ctx, 'f'))
    expect(emissions(ctx, 'read_batch')).toEqual([{ acted_on: 1, resolved: 1, observable: 1 }])
  })

  it('settles only the emitting agent\'s own batch hint, though a subagent shares its parent\'s session_id', async () => {
    const ctx = newSession()
    // FORMAT-DERIVED: `agent_id` is the payload field relay.ts buildEvent reads for a call made inside a subagent; the value is a real agentId from a CAPTURE transcript head (tests/hooks_bash.test.ts CAPTURED_TRANSCRIPT_HEAD).
    const asSubagent = (payload: Record<string, unknown>): Record<string, unknown> => ({ ...payload, agent_id: 'a2af08af400178684' })
    let t = T0
    for (const p of ['a', 'b', 'c']) t = (await serialGrep(ctx, t, p)).next
    for (const p of ['a', 'b', 'c']) {
      await at(t, 'pre_tool_use', asSubagent(grepPre(ctx, p)))
      await at(t + POST_AFTER, 'post_tool_use', asSubagent(grepPost(ctx, p, 1)))
      t += POST_AFTER + SERIAL_STEP
    }
    const pending = { acted_on: 0, resolved: 0, observable: 1 }
    expect(emissions(ctx, 'read_batch')).toEqual([pending, pending])
    // The subagent's next turn batches two Greps, so its own hint was heeded; the parent has not made a call since its hint.
    await at(t, 'pre_tool_use', asSubagent(grepPre(ctx, 'd')))
    await at(t + POST_AFTER, 'post_tool_use', asSubagent(grepPost(ctx, 'd', 1)))
    await at(t + POST_AFTER + 4, 'pre_tool_use', asSubagent(grepPre(ctx, 'e')))
    expect(emissions(ctx, 'read_batch')).toEqual([pending, { acted_on: 1, resolved: 1, observable: 1 }])
  })

  it('scores the brake acted on when the next search is token-goat answer, and not when it is another Grep', async () => {
    const acted = newSession()
    let t = T0
    for (const p of ['m1', 'm2', 'm3']) t = (await serialGrep(acted, t, p, 0)).next
    expect(emissions(acted, 'search_brake')).toEqual([{ acted_on: 0, resolved: 0, observable: 1 }])
    await at(t, 'pre_tool_use', bashPre(acted, 'token-goat answer "where is the batch hint decided"'))
    expect(emissions(acted, 'search_brake')).toEqual([{ acted_on: 1, resolved: 1, observable: 1 }])

    const ignored = newSession()
    let u = T0
    for (const p of ['m1', 'm2', 'm3', 'm4']) u = (await serialGrep(ignored, u, p, 0)).next
    expect(emissions(ignored, 'search_brake')).toEqual([{ acted_on: 0, resolved: 1, observable: 1 }])
  })

  // A new user prompt is a different task, so its first calls are no verdict on a hint shown under the last prompt. The row is closed as unobservable: left unresolved it still counted as ignored in hint-stats, and the agent's next verdict of that category swept it up too.
  it('closes a batch hint as unobservable when the next calls come under a new user prompt', async () => {
    const ctx = newSession()
    let t = T0
    for (const p of ['a', 'b', 'c']) t = (await serialGrep(ctx, t, p)).next
    const nextPrompt = { ...ctx, prompt_id: 'second-prompt' }
    for (const p of ['d', 'e']) t = (await serialGrep(nextPrompt, t, p)).next
    expect(emissions(ctx, 'read_batch')).toEqual([{ acted_on: 0, resolved: 1, observable: 0 }])
  })

  it('closes a search brake as unobservable when the next search comes under a new user prompt', async () => {
    const ctx = newSession()
    let t = T0
    for (const p of ['m1', 'm2', 'm3']) t = (await serialGrep(ctx, t, p, 0)).next
    const nextPrompt = { ...ctx, prompt_id: 'second-prompt' }
    await serialGrep(nextPrompt, t, 'n1')
    expect(emissions(ctx, 'search_brake')).toEqual([{ acted_on: 0, resolved: 1, observable: 0 }])
  })

  it('logs the Grep dedup note as an unobservable grep_dedup_hint emission', async () => {
    const ctx = newSession()
    // FORMAT-DERIVED: content-mode Grep `toolUseResult` shape as above; the dedup handler counts the lines of `content`, and six clears the default grep_dedup_min_matches of 5.
    const content = Array.from({ length: 6 }, (_, i) => `src/a.ts:${i + 1}:alpha`).join('\n')
    const input = { pattern: 'alpha', path: 'src', output_mode: 'content' }
    await at(T0, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'Grep', 'toolu_d1'), tool_input: input })
    await at(T0 + POST_AFTER, 'post_tool_use', { ...base(ctx, 'PostToolUse', 'Grep', 'toolu_d1'), tool_input: input, tool_response: { mode: 'content', numFiles: 0, filenames: [], content, numLines: 6 } })
    const repeat = contextOf(await at(T0 + POST_AFTER + SERIAL_STEP, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'Grep', 'toolu_d2'), tool_input: input }))
    expect(repeat, 'the trigger must really produce the dedup note').toContain('an identical Grep for')
    expect(emissions(ctx, 'grep_dedup_hint')).toEqual([{ acted_on: 0, resolved: 1, observable: 0 }])
  })
})

describe('call streak on the shipping clock', () => {
  it('stamps the real wall clock and treats back-to-back calls as batched', async () => {
    const ctx = newSession()
    const before = Date.now()
    const outs: string[] = []
    for (const p of ['a', 'b', 'c']) {
      outs.push(contextOf(await relayInProcess('pre_tool_use', grepPre(ctx, p))))
      outs.push(contextOf(await relayInProcess('post_tool_use', grepPost(ctx, p, 1))))
    }
    const after = Date.now()
    expect(outs.join('\n')).not.toContain(BATCH_MARK)
    const target = sessionSidecarPath(ctx.session_id, '.call-streak')
    expect(target).not.toBeNull()
    const state = JSON.parse(readFileSync(target!, 'utf8')) as { lastReadPostAt: number; serialRun: number }
    expect(state.lastReadPostAt).toBeGreaterThanOrEqual(before)
    expect(state.lastReadPostAt).toBeLessThanOrEqual(after)
    expect(state.serialRun).toBe(0)
  })
})

describe('hint categories', () => {
  it('knows the streak, dedup and poll categories', () => {
    for (const c of ['read_batch', 'search_brake', 'grep_dedup_hint', 'glob_dedup_hint', 'wait_poll']) expect(isHintCategory(c)).toBe(true)
  })
})

// HAND-DERIVED: a Grep event built by hand and a fixed epoch literal passed in as `now`; the assertion is that the streak sidecar carries exactly that literal, which no real clock read can equal.
describe('callStreakAfterFailure takes its clock from the caller', () => {
  it('stamps the passed now, not the wall clock', () => {
    const ctx = newSession()
    const event: HookEvent = { eventName: 'post_tool_use_failure', toolName: 'Grep', toolInput: { pattern: 'a', path: 'src' }, sessionId: ctx.session_id, agentId: undefined, raw: {} }
    const fixed = 1_700_000_000_000
    callStreakAfterFailure(event, 'other', fixed)
    const target = sessionSidecarPath(ctx.session_id, '.call-streak')
    expect(target).not.toBeNull()
    const state = JSON.parse(readFileSync(target!, 'utf8')) as { lastReadPostAt: number }
    expect(state.lastReadPostAt).toBe(fixed)
  })
})

describe('a second look at one log file', () => {
  // HAND-DERIVED: each command is typed by hand from the shapes the poll hint names; no captured host payload is needed.
  const look = async (ctx: Ctx, t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', bashPre(ctx, command)))

  it('hints the second tail of one log file, once, with the wait command', async () => {
    const ctx = newSession()
    expect(await look(ctx, T0, 'tail -n 5 build.log')).not.toContain('Second look')
    const second = await look(ctx, T0 + 10, 'tail -n 5 build.log')
    expect(second).toContain('[token-goat] Second look at build.log. Wait once instead, which ends when the file stops changing (or add --for <text> to wait for a line): token-goat wait "build.log" --max 110')
    expect(second).toContain(`--max ${DEFAULT_MAX_SECONDS}`)
  })

  // HAND-DERIVED: grep -i matches case-insensitively, so its text must not become a case-sensitive --for; the other flags stay literal.
  it('a case-insensitive grep look waits without --for, and says what the wait ends on', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'grep -i ERROR build.log')
    const second = await look(ctx, T0 + 10, 'grep -i ERROR build.log')
    expect(second).toContain('Second look at build.log. Wait once instead, which ends when the file stops changing')
    expect(second).toContain('(or add --for <text> to wait for a line): token-goat wait "build.log" --max 110')
    expect(second).not.toContain('--for "ERROR"')
  })

  it('a plain grep look waits for its own text with --for', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'grep ERROR build.log')
    expect(await look(ctx, T0 + 10, 'grep ERROR build.log')).toContain('token-goat wait "build.log" --for "ERROR" --max 110')
  })

  it('is silent when the second look is at another file', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'tail -n 5 build.log')
    expect(await look(ctx, T0 + 10, 'tail -n 5 other.log')).not.toContain('Second look')
  })

  it('a mutating call between two looks starts the run over', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'tail -n 5 build.log')
    await look(ctx, T0 + 10, 'npm test')
    expect(await look(ctx, T0 + 20, 'tail -n 5 build.log')).not.toContain('Second look')
  })

  it('stops at the session cap across pairs of looks', async () => {
    const ctx = newSession()
    const hints: string[] = []
    let t = T0
    for (const file of ['a.log', 'b.log', 'c.log']) {
      await look(ctx, t, `tail -n 5 ${file}`)
      hints.push(await look(ctx, t + 10, `tail -n 5 ${file}`))
      t += 20
    }
    expect(hints.filter((h) => h.includes('Second look'))).toHaveLength(MAX_POLL_HINTS_PER_SESSION)
    expect(hints[2]).not.toContain('Second look')
  })

  it('quotes a path with a space in the wait command', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'tail -n 5 "my build.log"')
    expect(await look(ctx, T0 + 10, 'tail -n 5 "my build.log"')).toContain('Second look at my build.log. Wait once instead, which ends when the file stops changing (or add --for <text> to wait for a line): token-goat wait "my build.log" --max 110')
  })

  it('a source file read twice with sed is not a poll', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'sed -n 1,20p src/a.ts')
    expect(await look(ctx, T0 + 10, 'sed -n 1,20p src/a.ts')).not.toContain('Second look')
  })

  it('a sed window or a head of a log file is a look', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'sed -n 1,20p build.log')
    expect(await look(ctx, T0 + 10, 'sed -n 1,20p build.log')).toContain('Second look at build.log.')
    const heads = newSession()
    await look(heads, T0, 'head -n 5 build.log')
    expect(await look(heads, T0 + 10, 'head -n 5 build.log')).toContain('Second look at build.log.')
  })

  it('a plain grep or wc of a log file is a look; a grep of source is not', async () => {
    const logs = newSession()
    await look(logs, T0, 'grep -c ERROR build.log')
    expect(await look(logs, T0 + 10, 'grep -c ERROR build.log')).toContain('Second look at build.log.')
    const counts = newSession()
    await look(counts, T0, 'wc -l build.log')
    expect(await look(counts, T0 + 10, 'wc -l build.log')).toContain('Second look at build.log.')
    const source = newSession()
    await look(source, T0, 'grep -c ERROR src/a.ts')
    expect(await look(source, T0 + 10, 'grep -c ERROR src/a.ts')).not.toContain('Second look')
  })

  it('a tail of a source file twice is not a poll', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'tail -n 5 src/a.ts')
    expect(await look(ctx, T0 + 10, 'tail -n 5 src/a.ts')).not.toContain('Second look')
  })

  // HAND-DERIVED: .err and .output count anywhere; .txt and .jsonl only under a task or logs folder.
  it.each([
    ['tail -n 5 build.err', true],
    ['tail -n 5 tasks/run/output.txt', true],
    ['tail -n 5 logs/stream.jsonl', true],
    ['tail -n 5 notes.txt', false],
    ['tail -n 5 src/data.jsonl', false],
  ])('%s twice: the second look hints %s', async (command, hinted) => {
    const ctx = newSession()
    await look(ctx, T0, command)
    expect((await look(ctx, T0 + 10, command)).includes('Second look')).toBe(hinted)
  })

  // HAND-DERIVED: an edit or a write is a mutating call, so the run starts over whatever file it touches.
  it.each([
    ['an edit', (ctx: Ctx): Record<string, unknown> => editPre(ctx)],
    ['a write', (ctx: Ctx): Record<string, unknown> => ({ ...base(ctx, 'PreToolUse', 'Write', 'toolu_write'), tool_input: { file_path: join(project, 'build.log'), content: 'ready\n' } })],
  ])('%s between two looks starts the run over', async (_kind, payload) => {
    const ctx = newSession()
    await look(ctx, T0, 'tail -n 5 build.log')
    await at(T0 + 5, 'pre_tool_use', payload(ctx))
    expect(await look(ctx, T0 + 10, 'tail -n 5 build.log')).not.toContain('Second look')
    expect(await look(ctx, T0 + 20, 'tail -n 5 build.log')).toContain('Second look at build.log.')
  })

  // HAND-DERIVED: the text in the hint is the grep's own pattern, quoted as the wait command needs it.
  it('the second grep of a log names its own pattern as the wait text', async () => {
    const ctx = newSession()
    await look(ctx, T0, 'grep -c ERROR build.log')
    expect(await look(ctx, T0 + 10, 'grep -c ERROR build.log')).toContain('Second look at build.log. Wait once instead: token-goat wait "build.log" --for "ERROR" --max 110')
  })

  // HAND-DERIVED: a grep flag or a regex character changes the matches, so the hint names no text.
  it.each([['grep -i ERROR build.log'], ['grep ERROR.x build.log']])('%s: the wait hint names no --for text', async (command) => {
    const ctx = newSession()
    await look(ctx, T0, command)
    const second = await look(ctx, T0 + 10, command)
    expect(second).toContain('Wait once instead, which ends when the file stops changing (or add --for <text> to wait for a line): token-goat wait "build.log" --max 110')
    expect(second).not.toContain('--for "')
  })

  // HAND-DERIVED: Copilot CLI sends the same command as toolArgs, which translateCopilotPayload maps to Bash.
  it('a Copilot CLI second tail of a log gets the same hint', async () => {
    const ctx = newSession()
    const copilotPre = async (t: number, command: string): Promise<string> => {
      const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'bash', tool_input: { command } })
      return contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', translated.tool_name, 'toolu_bash'), tool_input: translated.tool_input }))
    }
    await copilotPre(T0, 'tail -n 5 build.log')
    expect(await copilotPre(T0 + 10, 'tail -n 5 build.log')).toContain('Second look at build.log.')
  })
})

describe('a PowerShell look at one log file', () => {
  const claudePwsh = async (ctx: Ctx, t: number, command: string): Promise<string> => contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', 'PowerShell', 'toolu_pwsh'), tool_input: { command } }))
  // The platform stub makes shellOfEvent answer PowerShell for a Copilot CLI `powershell` call, which the bridge sends as Bash.
  const copilotPwsh = async (ctx: Ctx, t: number, command: string): Promise<string> => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'copilot_cli'
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'powershell', tool_input: { command } })
      return contextOf(await at(t, 'pre_tool_use', { ...base(ctx, 'PreToolUse', translated.tool_name, 'toolu_pwsh_copilot'), tool_input: translated.tool_input }))
    } finally {
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
      process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    }
  }
  const HOSTS: Array<[string, (ctx: Ctx, t: number, command: string) => Promise<string>]> = [
    ['Claude Code PowerShell tool', claudePwsh],
    ['Copilot CLI powershell on Windows', copilotPwsh],
  ]
  // HAND-DERIVED: each form is typed by hand from the Get-Content / Select-String shapes the poll hint names, not from a captured payload.
  const POSITIVE = [
    'Get-Content build.log -Tail 5',
    'gc build.log -Tail 5',
    'cat build.log',
    'type build.log',
    'Get-Content "build.log" -Last 5',
    "Get-Content 'build.log' -TotalCount 5",
    'Get-Content -Path build.log -Head 5',
    'Get-Content -LiteralPath build.log -First 5 -Raw',
    'get-content -raw -tail 5 build.log',
    'GET-CONTENT -Path "build.log" -Raw -Tail 5',
    'Select-String ERROR build.log',
    'sls "ERROR" build.log',
    'Select-String -Pattern ERROR -Path build.log',
    "Select-String -SimpleMatch -Pattern 'ERROR' -LiteralPath build.log -Quiet",
    'Get-Content build.log | Select-Object -Last 5',
  ]
  // HAND-DERIVED: each form is one a PowerShell look must refuse: a streaming switch, a second command, a redirect, an expanding string, a bad count, a second file.
  const NEGATIVE = [
    'Get-Content build.log -Wait',
    'Get-Content build.log -Tail 5; Remove-Item x.txt',
    'Get-Content build.log > out.txt',
    'Get-Content "build-$env:RUN.log" -Tail 5',
    'Get-Content build.log -Tail five',
    'Get-Content build.log -Path other.log',
    'Get-Content "build.log -Tail 5',
    'Get-Content src/a.ts -Tail 5',
    'Select-String ERROR build.log src/a.ts',
    'Get-Content build.log | Select-Object -Property Length',
    'Get-Content build.log | Where-Object { $_ -match "x" }',
  ]

  describe.each(HOSTS)('%s', (_host, look) => {
    it.each(POSITIVE)('%s: the second look hints the wait on build.log', async (command) => {
      const ctx = newSession()
      expect(await look(ctx, T0, command)).not.toContain('Second look')
      const second = await look(ctx, T0 + 10, command)
      expect(second).toContain('Second look at build.log.')
      expect(second).toContain('token-goat wait "build.log" --max 110')
    })

    it.each(NEGATIVE)('%s: the second look is not a poll', async (command) => {
      const ctx = newSession()
      await look(ctx, T0, command)
      expect(await look(ctx, T0 + 10, command)).not.toContain('Second look')
    })
  })
})

describe('hints.quiet_hours on the batch hint', () => {
  // HAND-DERIVED: the window is written around the captured instant T0 by tests/helpers/quiet_hours.ts; the third serial Grep carries the hint outside it, as the row above pins.
  afterEach(releaseClockAndWindow)

  it.each([['inside', false], ['outside', true]] as const)('%s the window the third serial Grep gives the hint: %s', async (where, given) => {
    pinClockAndWindow(new Date(T0), where)
    const ctx = newSession()
    const first = await serialGrep(ctx, T0, 'alpha')
    const second = await serialGrep(ctx, first.next, 'beta')
    const third = await serialGrep(ctx, second.next, 'gamma')
    expect(third.pre.includes(BATCH_MARK)).toBe(given)
  })
})
