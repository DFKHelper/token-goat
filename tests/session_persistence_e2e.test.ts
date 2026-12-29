/** Cross-process session-persistence smoke test against the BUILT bundle. The hooks run as a fresh `token-goat hook <event>` OS process per tool call, so session state (re-read dedup, bash-output recall index) only works if it is persisted to disk between processes. Before this layer existed, a second `pre_tool_use` for the same file in a separate process saw a cold session and emitted nothing. These tests drive the real bundle via separate `spawnSync` invocations sharing one TOKEN_GOAT_HOME and session id, asserting state survives the process boundary. They fail on a port without disk persistence. */

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BUNDLE } from './helpers/bundle.js'

let tgHome: string
let repo: string
let dataBase: string
let gitLog: string

// Hook processes get the probe's clean-repo answer: a stable build fingerprint with no real git to time out.
const probe = fileURLToPath(new URL('./helpers/git-spawn-probe.cjs', import.meta.url)).replaceAll(String.fromCharCode(92), '/')

/** The environment of a hook process. Its NODE_OPTIONS keeps what this run inherited: tests/setup/isolate-home.ts puts the permission-source filter there, and a hook process without it reads the machine policy through reg.exe, which on a loaded Windows machine ends as a timeout and turns a deny into a pass. */
function hookEnv(): NodeJS.ProcessEnv {
  const nodeOptions = [process.env['NODE_OPTIONS'], `--require "${probe}"`].filter(Boolean).join(' ')
  return { ...process.env, TOKEN_GOAT_HOME: tgHome, LOCALAPPDATA: dataBase, XDG_DATA_HOME: dataBase, TOKEN_GOAT_BASH_COMPRESS: '0', NODE_OPTIONS: nodeOptions, GIT_SPAWN_PROBE_CLEAN_REPO: '1', GIT_SPAWN_PROBE_OUT: gitLog }
}

/** Run the built bundle in a fresh process with the shared isolated home. */
function runHook(event: string, payload: unknown): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync(process.execPath, [BUNDLE, 'hook', event], {
    cwd: repo,
    env: hookEnv(),
    input: JSON.stringify(payload),
    encoding: 'utf8',
  })
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status }
}

function runCli(args: string[]): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync(process.execPath, [BUNDLE, ...args], {
    cwd: repo,
    env: { ...process.env, TOKEN_GOAT_HOME: tgHome, LOCALAPPDATA: dataBase, XDG_DATA_HOME: dataBase },
    encoding: 'utf8',
  })
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status }
}

beforeAll(() => {
  tgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-persist-home-'))
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-persist-repo-'))
  gitLog = path.join(tgHome, 'git-calls.log')
  fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{\n  "compilerOptions": { "strict": true }\n}\n')

  // TOKEN_GOAT_HOME isolates cross-process session state (disk_cache.ts's tokenGoatHome()), but config.toml lives under a separate path resolved by src/constants.ts's dataDir(), which on Windows honors LOCALAPPDATA instead -- without also isolating that, these spawned processes would read (and this suite would depend on) whatever the real machine's config.toml happens to contain. Pin LOCALAPPDATA/XDG_DATA_HOME to an isolated dir too, and seed protect_recent_reads = 0 there: these tests assert an immediate re-read still hard-denies, the exact scenario hints.protect_recent_reads's default (4) is designed to exempt (see tests/hooks_read.test.ts for that field's own dedicated coverage).
  dataBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-persist-data-'))
  const configDir = process.platform === 'win32'
    ? path.join(dataBase, 'dfk-helper', 'token-goat')
    : path.join(dataBase, 'token-goat')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.toml'), '[hints]\nprotect_recent_reads = 0\n', 'utf8')
}, 120_000)

afterAll(() => {
  for (const d of [tgHome, repo, dataBase]) {
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
})

describe('a hook process runs under the suite\'s shared preloads', () => {
  it('has the permission-source filter installed beside the git probe, so no reg.exe policy read can time out', () => {
    // A node process given the hook environment reports whether the filter's global is installed. The filter is what makes src/rewrite_permission.ts skip every registry source.
    const res = spawnSync(process.execPath, ['-e', "process.stdout.write(typeof globalThis[Symbol.for('token-goat.permission-source-filter')])"], { cwd: repo, env: hookEnv(), encoding: 'utf8' })
    expect(res.stdout, res.stderr).toBe('function')
    expect(hookEnv().NODE_OPTIONS).toContain(process.env['NODE_OPTIONS'] ?? '')
    expect(hookEnv().NODE_OPTIONS).toContain(probe)
  })
})

describe('re-read dedup survives the process boundary', () => {
  it('a second pre_read of the same file in a new process emits the re-read hint', () => {
    const tsconfig = path.join(repo, 'tsconfig.json')
    const payload = { session_id: 'e2e-read', tool_name: 'Read', tool_input: { file_path: tsconfig } }

    // First read (process 1): records the read, no hint yet.
    const first = runHook('pre_tool_use', payload)
    expect(first.status).toBe(0)
    expect(first.stdout).not.toMatch(/[Aa]lready read/)

    // The session state must have been written to disk for the next process.
    expect(fs.existsSync(path.join(tgHome, 'sessions', 'e2e-read.json'))).toBe(true)

    // The host ran the Read: its PostToolUse (process 2) is what turns the booking into a delivered read. FORMAT-DERIVED: post Read payload shape as in tests/hook_registry_policy_spawns_e2e.test.ts.
    expect(runHook('post_tool_use', { ...payload, tool_response: { file: { content: fs.readFileSync(tsconfig, 'utf8') } } }).status).toBe(0)

    // Second read (process 3, cold memory): must see the prior read via disk.
    const second = runHook('pre_tool_use', payload)
    expect(second.status).toBe(0)
    expect(second.stdout).toMatch(/[Aa]lready read/)
    expect(second.stdout).toContain('tsconfig.json')
  })
})

describe('bash-output recall survives the process boundary', () => {
  it('stores in post, then recalls the cached output by id from separate processes', () => {
    const command = 'npm run build'
    const output = 'BUILD OK ' + 'x'.repeat(700) + '\n' // exceed MIN_CACHE_BYTES (512)

    // Process 1: post_tool_use caches the build output + session recall index.
    const post = runHook('post_tool_use', {
      session_id: 'e2e-bash',
      tool_name: 'Bash',
      tool_input: { command },
      tool_response: { output },
      cwd: repo,
    })
    expect(post.status).toBe(0)
    expect(fs.existsSync(path.join(tgHome, 'bash_outputs'))).toBe(true)
    expect(fs.readFileSync(gitLog, 'utf8')).toContain('["rev-parse","--show-toplevel","HEAD"]')

    // Process 2: pre_tool_use for the same build command emits a recall hint naming the cached id — only possible if the session index persisted.
    const pre = runHook('pre_tool_use', {
      session_id: 'e2e-bash',
      tool_name: 'Bash',
      tool_input: { command },
      cwd: repo,
    })
    expect(pre.status).toBe(0)
    expect(pre.stdout).toContain('token-goat bash-output ')

    const idMatch = pre.stdout.match(/bash-output ([a-f0-9]{16})/)
    expect(idMatch).not.toBeNull()
    const id = idMatch![1]!

    // Process 3: the session-less CLI recalls the full content by id from disk.
    const recall = runCli(['bash-output', id])
    expect(recall.status).toBe(0)
    expect(recall.stdout).toContain('BUILD OK')
  })
})

describe('markdown hard re-read deny survives an intervening unrelated tool call', () => {
  it('Read -> PostToolUse -> unrelated Bash -> identical Read is hard-denied (regression for the aa4018c9 markdown deny, mirroring a live-session transcript)', () => {
    const mdFile = path.join(repo, 'notes.md')
    fs.writeFileSync(
      mdFile,
      '# Notes\n\n## Heading One\nfoo bar baz\n\n## Heading Two\nqux qux qux\n\n## Heading Three\nzzz zzz zzz\n',
    )
    const sessionId = 'e2e-md-reread'
    const readPayload = { session_id: sessionId, tool_name: 'Read', tool_input: { file_path: mdFile, offset: 1, limit: 90 } }

    // Process 1: Read #1 (PreToolUse) -- first read, recorded, not denied.
    const pre1 = runHook('pre_tool_use', readPayload)
    expect(pre1.status).toBe(0)
    expect(pre1.stdout).not.toMatch(/"decision":"block"/)

    // Process 2: Read #1 (PostToolUse) -- captures the snapshot used for the diff/unchanged check.
    const post1 = runHook('post_tool_use', {
      ...readPayload,
      tool_response: { content: fs.readFileSync(mdFile, 'utf8') },
    })
    expect(post1.status).toBe(0)

    // Process 3 + 4: one intervening, unrelated Bash tool call (Pre + Post), same session id.
    const preBash = runHook('pre_tool_use', { session_id: sessionId, tool_name: 'Bash', tool_input: { command: 'echo hello' } })
    expect(preBash.status).toBe(0)
    const postBash = runHook('post_tool_use', {
      session_id: sessionId,
      tool_name: 'Bash',
      tool_input: { command: 'echo hello' },
      tool_response: { output: 'hello\n' },
    })
    expect(postBash.status).toBe(0)

    // Process 5: Read #2 -- identical offset/limit, same file, same session. Must be a hard deny (decision: block), never a silent pass-through of the full content again.
    const pre2 = runHook('pre_tool_use', readPayload)
    expect(pre2.status).toBe(0)
    const parsed = JSON.parse(pre2.stdout) as { decision?: string; reason?: string }
    expect(parsed.decision).toBe('block')
    expect(parsed.reason).toMatch(/already read|unchanged since last read/i)
  })
})

describe('the compaction epoch survives the process boundary (shipping-path coverage for fd77cdd6)', () => {
  it('an identical re-read is denied before pre_compact and passes through after it, driven end-to-end through the built bundle', () => {
    const mdFile = path.join(repo, 'epoch-notes.md')
    fs.writeFileSync(mdFile, '# Epoch\n\n## One\naaa aaa aaa\n\n## Two\nbbb bbb bbb\n')
    const sessionId = 'e2e-compact-epoch'
    const readPayload = { session_id: sessionId, tool_name: 'Read', tool_input: { file_path: mdFile } }

    expect(runHook('pre_tool_use', readPayload).status).toBe(0)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: { content: fs.readFileSync(mdFile, 'utf8') } }).status).toBe(0)

    // Baseline in a separate process: without a compaction the re-read is still denied, so a later pass-through can only be the epoch and not a broken ledger.
    const beforeCompact = runHook('pre_tool_use', readPayload)
    expect(beforeCompact.status).toBe(0)
    expect((JSON.parse(beforeCompact.stdout) as { decision?: string }).decision).toBe('block')

    // The compaction itself, in its own process -- this is the stamp whose cross-process persistence the unit tests can only assert through an in-memory export.
    const compact = runHook('pre_compact', { session_id: sessionId })
    expect(compact.status).toBe(0)

    // The fix: the model no longer holds the file, so the identical re-read must pass through as a full read rather than being denied or answered with a diff against a baseline it cannot see.
    const afterCompact = runHook('pre_tool_use', readPayload)
    expect(afterCompact.status).toBe(0)
    expect(afterCompact.stdout).not.toMatch(/"decision":"block"/)
    expect(afterCompact.stdout).not.toMatch(/unchanged since last read/i)
  })
})

describe('sibling subagents get independent re-read dedup ledgers (regression: agent_id salting)', () => {
  it('a sibling subagent\'s genuinely-first read of a file already read by another subagent in the same session is not denied', () => {
    const mdFile = path.join(repo, 'shared-notes.md')
    fs.writeFileSync(
      mdFile,
      '# Shared\n\n## Heading One\nfoo\n\n## Heading Two\nbar\n\n## Heading Three\nbaz\n',
    )
    const sessionId = 'e2e-subagent-session'
    const readPayload = (agentId: string): unknown => ({
      session_id: sessionId,
      agent_id: agentId,
      tool_name: 'Read',
      tool_input: { file_path: mdFile, offset: 1, limit: 90 },
    })

    // Agent A (subagent) reads the file for its own first time -- not denied.
    const preA1 = runHook('pre_tool_use', readPayload('agent-A'))
    expect(preA1.status).toBe(0)
    expect(preA1.stdout).not.toMatch(/"decision":"block"/)
    // A real Read always completes with a post_tool_use call, which is what stores the content snapshot the exact-overlap re-read deny revalidates against (defect B) -- without it there is no fingerprint to confirm agent-A's second read below is genuinely unchanged.
    expect(
      runHook('post_tool_use', {
        ...(readPayload('agent-A') as Record<string, unknown>),
        tool_response: { content: fs.readFileSync(mdFile, 'utf8') },
      }).status,
    ).toBe(0)

    // Agent B (a sibling subagent -- SAME session_id, different agent_id) reads the SAME file for its own genuinely-first time. Before salting the persisted session-state key by agent_id, this was denied purely because Agent A had already read it: a false positive across sibling agents sharing one session_id.
    const preB1 = runHook('pre_tool_use', readPayload('agent-B'))
    expect(preB1.status).toBe(0)
    expect(preB1.stdout).not.toMatch(/"decision":"block"/)

    // Sanity: Agent A reading the SAME file a second time is still correctly hard-denied -- dedup must still work within one agent's own lineage.
    const preA2 = runHook('pre_tool_use', readPayload('agent-A'))
    expect(preA2.status).toBe(0)
    expect(preA2.stdout).toMatch(/"decision":"block"/)

    // Sanity: the main thread (no agent_id, same session_id) is its own independent lineage too -- its first read of the file is not denied by either subagent's reads.
    const preMain = runHook('pre_tool_use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: mdFile, offset: 1, limit: 90 },
    })
    expect(preMain.status).toBe(0)
    expect(preMain.stdout).not.toMatch(/"decision":"block"/)
  })
})

describe('pre_compact manifest sees subagent edits (regression: agent_id salting drops them from the parent manifest)', () => {
  it('a file edited only by a sibling subagent still appears in the parent pre_compact manifest', () => {
    // Project-shaped rather than under `repo`, which the OS puts inside the temp root: the manifest drops noise paths from its read rows and every OS temp root is on that list, so a read of a file under `repo` never reaches the rows this control asserts on. The edited path can stay under `repo` because edits are exempt from that filter. Nothing here reads file A off disk -- the post_tool_use payload carries its content inline.
    const fileA = `${path.parse(os.tmpdir()).root.split(path.sep).join('/')}tg-persist-project/parent-touched.md`
    const fileB = path.join(repo, 'subagent-edited.md')
    fs.writeFileSync(fileB, '# B\n')
    const sessionId = 'e2e-compact-subagent'

    // Parent thread (no agent_id) reads file A -- lands in the plain, unsalted blob.
    const parentRead = runHook('pre_tool_use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: fileA },
    })
    expect(parentRead.status).toBe(0)
    const parentReadPost = runHook('post_tool_use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: fileA },
      tool_response: { content: '# A\n' },
    })
    expect(parentReadPost.status).toBe(0)

    // A sibling subagent (same session_id, distinct agent_id) edits file B -- this lands in a SEPARATE agent-salted blob (`<sid>:agent:<aid>`), never the parent's.
    const subagentEdit = runHook('post_tool_use', {
      session_id: sessionId,
      agent_id: 'subagent-1',
      tool_name: 'Write',
      tool_input: { file_path: fileB, content: '# B edited\n' },
    })
    expect(subagentEdit.status).toBe(0)

    // Sanity: the subagent's edit really did persist under a separate, salted blob file.
    const siblingBlob = fs.readdirSync(path.join(tgHome, 'sessions')).find((f) => f.includes('_agent_'))
    expect(siblingBlob).toBeDefined()

    // pre_compact runs on the parent thread (no agent_id). Before the fix, its manifest only ever saw the plain unsalted blob and never knew file B was edited at all -- exactly the context compaction is supposed to preserve.
    const compact = runHook('pre_compact', { session_id: sessionId })
    expect(compact.status).toBe(0)
    // Claude Code (the harness tests/setup/isolate-home.ts pins) reads PreCompact stdout verbatim, so the manifest is the raw output with no JSON envelope.
    expect(compact.stdout.trim().length).toBeGreaterThan(0)
    expect(compact.stdout).toContain('subagent-edited.md')
    expect(compact.stdout).toMatch(/### Edited files/)
    // File A (parent's own read, never edited) must still show up as read, not edited.
    expect(compact.stdout).toContain('parent-touched.md')
  })
})

describe('"latest session" resolution skips subagent-salted blobs (regression: agent_id salting)', () => {
  it('session-summary with no explicit session id resolves to the parent session, not a newer subagent blob', () => {
    const sessionId = 'e2e-latest-session-parent'
    const parentFile = path.join(repo, 'latest-session-parent-file.md')
    fs.writeFileSync(parentFile, '# parent\n')

    // Parent activity happens first.
    const parentRead = runHook('pre_tool_use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: parentFile },
    })
    expect(parentRead.status).toBe(0)
    const parentPost = runHook('post_tool_use', {
      session_id: sessionId,
      tool_name: 'Read',
      tool_input: { file_path: parentFile },
      tool_response: { content: fs.readFileSync(parentFile, 'utf8') },
    })
    expect(parentPost.status).toBe(0)

    // A subagent (SAME session_id, distinct agent_id) is active AFTER the parent's last activity, so its blob is the newest file on disk by mtime.
    const subagentFile = path.join(repo, 'latest-session-subagent-file.md')
    fs.writeFileSync(subagentFile, '# subagent\n')
    const subagentRead = runHook('pre_tool_use', {
      session_id: sessionId,
      agent_id: 'newer-subagent',
      tool_name: 'Read',
      tool_input: { file_path: subagentFile },
    })
    expect(subagentRead.status).toBe(0)
    const subagentPost = runHook('post_tool_use', {
      session_id: sessionId,
      agent_id: 'newer-subagent',
      tool_name: 'Read',
      tool_input: { file_path: subagentFile },
      tool_response: { content: fs.readFileSync(subagentFile, 'utf8') },
    })
    expect(subagentPost.status).toBe(0)

    // Force deterministic mtime ordering (real-clock ordering across two spawned processes can tie on fast/low-resolution filesystems): bump the subagent's salted blob strictly into the future so this test reliably reproduces "subagent blob is the newest file on disk", the exact condition the bug depends on. The parent's own blob keeps its natural just-written mtime, which is already the most recent among every OTHER (non-agent-salted) session file from earlier tests in this shared tgHome.
    const sessionsDir = path.join(tgHome, 'sessions')
    const parentBlobPath = path.join(sessionsDir, `${sessionId}.json`)
    expect(fs.existsSync(parentBlobPath)).toBe(true)
    // Found by its salt marker rather than by reconstructing the filename: what this test is about is that session-summary resolves to the parent and not to a newer salted blob, and the agent id's exact spelling on disk is an implementation detail of sessionFileStem (it is a digest, so that the salt survives the 64-char cap). Reconstructing it here would pin this test to that spelling while testing nothing about it.
    const salted = fs.readdirSync(sessionsDir).filter((f) => f.startsWith(`${sessionId}_agent_`) && f.endsWith('.json'))
    expect(salted).toHaveLength(1)
    const subagentBlobPath = path.join(sessionsDir, salted[0]!)
    const future = new Date(Date.now() + 60_000)
    fs.utimesSync(subagentBlobPath, future, future)

    // Sanity: the subagent's salted blob really is the newest file on disk.
    const files = fs.readdirSync(sessionsDir).map((f) => ({ f, mtime: fs.statSync(path.join(sessionsDir, f)).mtimeMs }))
    const newestFile = files.sort((a, b) => b.mtime - a.mtime)[0]!.f
    expect(newestFile).toContain('_agent_')

    // With no explicit session id, session-summary must still resolve to the genuine parent session, not the subagent's narrower, newer-on-disk blob.
    const summary = runCli(['session-summary', '--json'])
    expect(summary.status).toBe(0)
    const parsed = JSON.parse(summary.stdout) as { sessionId?: string }
    expect(parsed.sessionId).toBe(sessionId)

    // compact-hint (which uses findLatestSessionId directly) must agree.
    const hint = runCli(['compact-hint', '--json'])
    expect(hint.status).toBe(0)
    const hintParsed = JSON.parse(hint.stdout) as { sessionId?: string }
    expect(hintParsed.sessionId).toBe(sessionId)
  })
})

describe('WebFetch recall survives the process boundary', () => {
  it('a pre_fetch of a previously fetched URL in a new process emits the web-output recall hint', () => {
    const url = 'https://example.com/doc'
    const body = 'web body line\n'.repeat(120) // > 1KB, above the post-fetch cache threshold

    // Process 1: cache the response body to disk and record the URL in the session.
    const first = runHook('post_tool_use', {
      session_id: 'e2e-web',
      tool_name: 'WebFetch',
      tool_input: { url },
      tool_response: { output: body },
    })
    expect(first.status).toBe(0)
    expect(fs.existsSync(path.join(tgHome, 'web_outputs'))).toBe(true)
    expect(fs.readdirSync(path.join(tgHome, 'web_outputs')).length).toBe(1)

    // Process 2 (cold memory): the recall hint must cross the process boundary via the persisted session state plus the on-disk web_outputs blob.
    const second = runHook('pre_tool_use', {
      session_id: 'e2e-web',
      tool_name: 'WebFetch',
      tool_input: { url },
    })
    expect(second.status).toBe(0)
    expect(second.stdout).toMatch(/web-output/)
  })
})

describe('a cut-short whole Read repeat count survives the process boundary', () => {
  /** A 60-line file whose whole Read the host cut after line 20: the marker and the first 20 numbered lines. */
  function cutShortFixture(file: string): { cutResponse: { content: string } } {
    const body = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    // Backdated: a file rewritten inside the timestamp tick has no trusted stat, so its count is not kept at all.
    const past = (Date.now() - 60_000) / 1000
    fs.writeFileSync(file, body)
    fs.utimesSync(file, past, past)
    const shown = body.split('\n').slice(0, 20).map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join('\n')
    const marker = `[Truncated: PARTIAL view - ${file}: showing lines 1-20 of 60 total (cap 25000). Call Read with offset=21 limit=40 for the next page.]`
    return { cutResponse: { content: `${marker}\n${shown}` } }
  }

  it('the third whole read of an unchanged cut-short small file is refused and names the unseen lines', () => {
    const file = path.join(repo, 'cut-short-repeat.txt')
    const { cutResponse } = cutShortFixture(file)
    const readPayload = { session_id: 'e2e-cut-repeat', tool_name: 'Read', tool_input: { file_path: file } }

    // Read 1: cut short. Read 2: the first repeat, served. Each Read is its own pre and post process.
    expect(runHook('pre_tool_use', readPayload).status).toBe(0)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)
    const second = runHook('pre_tool_use', readPayload)
    expect(second.stdout).not.toMatch(/"decision":"block"/)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)

    // Read 3: the count from read 2 must have survived its save, so this one is refused.
    const third = runHook('pre_tool_use', readPayload)
    expect(third.status).toBe(0)
    const parsed = JSON.parse(third.stdout) as { decision?: string; reason?: string }
    expect(parsed.decision).toBe('block')
    expect(parsed.reason).toMatch(/21/)
  })

  it('a ranged read of the unseen lines is served across processes after a cut-short whole read', () => {
    const file = path.join(repo, 'cut-short-ranged.txt')
    const { cutResponse } = cutShortFixture(file)
    const readPayload = { session_id: 'e2e-cut-ranged', tool_name: 'Read', tool_input: { file_path: file } }

    expect(runHook('pre_tool_use', readPayload).status).toBe(0)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)
    const ranged = runHook('pre_tool_use', { ...readPayload, tool_input: { file_path: file, offset: 21, limit: 40 } })
    expect(ranged.status).toBe(0)
    expect(ranged.stdout).not.toMatch(/"decision":"block"/)
  })

  /** Reads the cut-short file twice (the second is the first repeat, served) and returns the refused third read's payload. */
  function refusedThird(file: string, sessionId: string): { readPayload: { session_id: string; tool_name: string; tool_input: { file_path: string } }; cutResponse: { content: string } } {
    const { cutResponse } = cutShortFixture(file)
    const readPayload = { session_id: sessionId, tool_name: 'Read', tool_input: { file_path: file } }
    expect(runHook('pre_tool_use', readPayload).status).toBe(0)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)
    expect(runHook('pre_tool_use', readPayload).stdout).not.toMatch(/"decision":"block"/)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)
    expect(JSON.parse(runHook('pre_tool_use', readPayload).stdout) as { decision?: string }).toMatchObject({ decision: 'block' })
    return { readPayload, cutResponse }
  }

  it('a whole read after a compaction is served again, across processes', () => {
    const file = path.join(repo, 'cut-short-compact.txt')
    const { readPayload } = refusedThird(file, 'e2e-cut-compact')
    expect(runHook('pre_compact', { session_id: 'e2e-cut-compact' }).status).toBe(0)
    const afterCompact = runHook('pre_tool_use', readPayload)
    expect(afterCompact.status).toBe(0)
    expect(afterCompact.stdout).not.toMatch(/"decision":"block"/)
  })

  it('a whole read after the file changed outside the session is served, across processes', () => {
    const file = path.join(repo, 'cut-short-outside.txt')
    const { readPayload } = refusedThird(file, 'e2e-cut-outside')
    const later = (Date.now() - 30_000) / 1000
    fs.writeFileSync(file, 'changed outside\n')
    fs.utimesSync(file, later, later)
    const afterChange = runHook('pre_tool_use', readPayload)
    expect(afterChange.status).toBe(0)
    expect(afterChange.stdout).not.toMatch(/"decision":"block"/)
  })
})

describe('a cut-short saved result names the unseen lines across processes', () => {
  it('the refusal of a repeat read of a cut-short task output names the lines the host never showed', () => {
    const dir = path.join(repo, 'tasks')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'cutart0001.output')
    const body = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const past = (Date.now() - 60_000) / 1000
    fs.writeFileSync(file, body)
    fs.utimesSync(file, past, past)
    const shown = body.split('\n').slice(0, 20).map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join('\n')
    const marker = `[Truncated: PARTIAL view - ${file}: showing lines 1-20 of 60 total (cap 25000). Call Read with offset=21 limit=40 for the next page.]`
    const cutResponse = { content: `${marker}\n${shown}` }
    const readPayload = { session_id: 'e2e-cut-artifact', tool_name: 'Read', tool_input: { file_path: file } }

    expect(runHook('pre_tool_use', readPayload).status).toBe(0)
    expect(runHook('post_tool_use', { ...readPayload, tool_response: cutResponse }).status).toBe(0)
    // The first refusal after the cut-short read carries the full reason; a repeat only points back at it.
    const refused = runHook('pre_tool_use', readPayload)
    expect(refused.status).toBe(0)
    const parsed = JSON.parse(refused.stdout) as { decision?: string; reason?: string }
    expect(parsed.decision).toBe('block')
    expect(parsed.reason).toContain('--lines 21-60')
    expect(parsed.reason).not.toContain('--tail 50')
  })
})
