// A stored `unknown` git marker already decides a staleness check, and a folder whose git was killed is not asked again for a few minutes, so a slow git costs one wait rather than one per hook. PROVENANCE: HAND-DERIVED. The fingerprint calls are the two git calls src/bash_output_cache.ts::readGitStateFingerprintSync makes (rev-parse, status), answered by tests/helpers/canned_git.ts, whose KILLED_GIT is the Node ETIMEDOUT shape CAPTURED in src/util.ts::runGit. The hook events are FORMAT-DERIVED from tests/bash_cd_prefixed_output_cache_key.test.ts (Claude Code: tool_name/tool_input) and tests/bash_head_bounded_output.test.ts (Copilot CLI: toolName with toolArgs as a JSON string); neither is a new capture.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getBashOutput, isBashEntryStale } from '../src/bash_output_cache.js'
import { invalidateConfigCache } from '../src/config.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type * as UtilModule from '../src/util.js'
import { KILLED_GIT, cannedFingerprintAnswer, cannedGit, storedBashOutputSync } from './helpers/canned_git.js'
import type { CannedGit } from './helpers/canned_git.js'

const seam = vi.hoisted(() => ({ canned: null as CannedGit | null, killed: false, gitCalls: 0 }))

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    runGit: (args: string[], opts?: Parameters<typeof actual.runGit>[1]) => {
      const fingerprint = args[0] === 'rev-parse' || args[0] === 'status'
      if (fingerprint) seam.gitCalls += 1
      if (fingerprint && seam.killed) return KILLED_GIT
      return seam.canned === null ? actual.runGit(args, opts) : (cannedFingerprintAnswer(seam.canned, opts?.cwd, args) ?? KILLED_GIT)
    },
  }
})

const dirs: string[] = []
const OUTPUT = 'ok\n'.repeat(400)
// HAND-DERIVED: rustc's error[E0425] diagnostic shape, 30 lines, the size tests/bash_cd_prefixed_output_cache_key.test.ts uses to clear the recall floor.
const BUILD_FAILURE = Array.from({ length: 30 }, (_, i) => `error[E0425]: cannot find value limit${i} in this scope`).join('\n')

beforeEach(() => {
  clearModuleCaches()
  seam.canned = cannedGit()
  seam.killed = false
  seam.gitCalls = 0
  vi.stubEnv('TOKEN_GOAT_BASH_COMPRESS', '0')
  invalidateConfigCache()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  invalidateConfigCache()
  seam.canned = null
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function scratchDir(): string {
  const dir = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slow-git-')))
  dirs.push(dir)
  return dir
}

/** Stores `npm test` under a git state that is killed, so the entry carries the unknown marker. */
async function storedUnknown(dir: string, command = 'npm test') {
  seam.killed = true
  const id = storedBashOutputSync(command, OUTPUT, 0, dir)
  seam.killed = false
  const entry = await getBashOutput(id)
  if (entry === null) throw new Error('the entry just stored did not come back')
  return entry
}

describe('an entry stored under an unknown git state', () => {
  it('is stale without asking git again', async () => {
    const dir = scratchDir()
    const entry = await storedUnknown(dir)
    clearModuleCaches()
    seam.gitCalls = 0
    expect(isBashEntryStale(entry, 'npm test', dir)).toBe(true)
    expect(seam.gitCalls, 'the marker decides, so no git process starts').toBe(0)
  })
})

describe('a folder whose git was killed', () => {
  it('is not asked again until the memory expires, and is asked again after it', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    const dir = scratchDir()
    await storedUnknown(dir)
    expect(seam.gitCalls, 'the killed read itself').toBeGreaterThan(0)
    seam.gitCalls = 0
    storedBashOutputSync('npm test', OUTPUT, 0, dir)
    storedBashOutputSync('npm run lint', OUTPUT, 0, dir)
    expect(seam.gitCalls, 'later hooks in the same folder ask nothing').toBe(0)
    vi.advanceTimersByTime(3_600_000)
    storedBashOutputSync('npm test', OUTPUT, 0, dir)
    expect(seam.gitCalls, 'an hour later git is asked again').toBeGreaterThan(0)
  })

  it('never turns unknown into unchanged: an entry stored healthy is stale while the folder is remembered, with no git call', async () => {
    const dir = scratchDir()
    const id = storedBashOutputSync('npm test', OUTPUT, 0, dir)
    const healthy = await getBashOutput(id)
    if (healthy === null) throw new Error('the healthy entry did not come back')
    expect(isBashEntryStale(healthy, 'npm test', dir), 'a healthy repeat is fresh').toBe(false)
    await storedUnknown(dir, 'npm run lint')
    seam.gitCalls = 0
    expect(isBashEntryStale(healthy, 'npm test', dir)).toBe(true)
    expect(seam.gitCalls).toBe(0)
  })

  it('keeps a bounded memory: a folder asked about long ago is asked again after many others were killed', () => {
    const first = scratchDir()
    seam.killed = true
    storedBashOutputSync('npm test', OUTPUT, 0, first)
    for (let i = 0; i < 100; i++) storedBashOutputSync('npm test', OUTPUT, 0, scratchDir())
    seam.killed = false
    seam.gitCalls = 0
    storedBashOutputSync('npm test', OUTPUT, 0, first)
    expect(seam.gitCalls, 'the oldest folder fell out of the bounded memory').toBeGreaterThan(0)
  })
})

// Provenance: FORMAT-DERIVED, see the header.
const SHAPES = [
  ['claude_code', (cwd: string, command: string, sid: string): HookEvent => ({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw: { cwd, tool_name: 'Bash', tool_input: { command } } })],
  ['copilot_cli', (cwd: string, command: string, sid: string): HookEvent => ({ eventName: 'pre_tool_use', toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw: { cwd, toolName: 'bash', toolArgs: JSON.stringify({ command }) } })],
] as const

const COMMANDS = ['cargo build', 'git status --porcelain -- a.txt', 'git diff --stat -- a.txt'] as const

describe.each(SHAPES)('the pre Bash hook (%s payload)', (_name, makeEvent) => {
  it.each(COMMANDS)('reads the git state of the folder once for %s', async (COMMAND) => {
    const dir = scratchDir()
    const sid = `s-slow-git-${process.pid}-${Math.random().toString(36).slice(2)}`
    loadSessionState(sid)
    const post: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: COMMAND }, sessionId: sid, agentId: undefined, raw: { cwd: dir, tool_name: 'Bash', tool_input: { command: COMMAND }, tool_response: { stdout: BUILD_FAILURE, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } } }
    await postBashHandler(post)
    saveSessionState(sid)
    clearModuleCaches()
    loadSessionState(sid)
    if (seam.canned !== null) seam.canned.status = ' M a.txt\0'
    seam.gitCalls = 0
    preBashHandler(makeEvent(dir, COMMAND, sid))
    saveSessionState(sid)
    expect(seam.gitCalls, 'one rev-parse and one status, not a pair per staleness check').toBe(2)
  })
})
