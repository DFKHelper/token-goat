// The cross-session evidence advisory is the weakest thing the pre-read hook can say, so it never replaces what a gate would say about the same file. PROVENANCE: HAND-DERIVED. Each file is written here so its gate's trigger holds by construction (a lock file's name, a markdown file of at least 4000 bytes with three headings, a plain file just over the 100 KB large-file line and under the 128 KiB evidence cap), and the expected gate text is the substring the sibling tests in tests/hooks_read.test.ts assert for the same input with the advisory off.

import './helpers/load_tree_sitter_fold.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as EvidenceCache from '../src/evidence_cache.js'
import { findVerifiedFileEvidence } from '../src/evidence_cache.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { runAdapter } from '../src/hook_adapters.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePayload } from '../src/hooks_cli.js'
import { buildEvent } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { expectHookType } from './helpers/hook-output.js'

// Passes every call through; the one row that needs the lookup to throw arms a single failing call.
vi.mock('../src/evidence_cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EvidenceCache>()
  return { ...actual, findVerifiedFileEvidence: vi.fn(actual.findVerifiedFileEvidence) }
})

const tmpDirs: string[] = []

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evidence-gates-'))
  tmpDirs.push(repo)
  fs.writeFileSync(path.join(repo, '.git'), '')
  return repo
}

function readEvent(eventName: 'pre_tool_use' | 'post_tool_use', sessionId: string, filePath: string, repo: string): HookEvent {
  return { eventName, toolName: 'Read', toolInput: { file_path: filePath }, sessionId, agentId: undefined, raw: { cwd: repo } }
}

/** Session A reads `name` and so leaves cached evidence for it; returns the file and the repo. */
function cachedByAnotherSession(name: string, text: string): { repo: string; file: string } {
  const repo = makeRepo()
  const file = path.join(repo, name)
  fs.writeFileSync(file, text)
  const earlier = new Date(Date.now() - 3_600_000)
  fs.utimesSync(file, earlier, earlier)
  postReadHandler(readEvent('post_tool_use', 'session-a', file, repo))
  expect(findVerifiedFileEvidence(repo, file, text), 'the premise: evidence for this file is cached').not.toBeNull()
  return { repo, file }
}

beforeEach(() => {
  process.env.TOKEN_GOAT_CROSS_SESSION_READ_DEDUP = '1'
  clearModuleCaches()
})

afterEach(() => {
  delete process.env.TOKEN_GOAT_CROSS_SESSION_READ_DEDUP
  clearModuleCaches()
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('the cross-session evidence advisory yields to the pre-read gates', () => {
  it('leaves a lock file its deny', () => {
    const { repo, file } = cachedByAnotherSession('package-lock.json', '{"lockfileVersion":3,"packages":{}}\n')

    const result = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))

    expectHookType(result, 'deny')
    if (result.hookType === 'deny') expect(result.message).toContain('Lock files are rarely useful')
  })

  it('leaves a first-read markdown file its heading tree', () => {
    const headings = '# Title\nIntro text.\n\n## Installation\nSteps.\n\n### Quick Start\nMore.\n\n## Usage\nHow to use it.\n'
    const { repo, file } = cachedByAnotherSession('notes.md', headings + 'x'.repeat(5000) + '\n')

    const result = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))

    expectHookType(result, 'context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('Large markdown file')
      expect(result.context).not.toContain('Verified cross-session evidence')
    }
  })

  it('leaves a large file its large-file nudge', () => {
    const { repo, file } = cachedByAnotherSession('big.bin', 'x'.repeat(110 * 1024))

    const result = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))

    expectHookType(result, 'context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('is large')
      expect(result.context).not.toContain('Verified cross-session evidence')
    }
  })
})

describe('the cross-session evidence advisory text', () => {
  it('withholds the advisory for evidence read through a link out of the project, and keeps it in-root', () => {
    const repo = makeRepo()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-evidence-outside-'))
    tmpDirs.push(outside)
    const old = new Date(Date.now() - 3_600_000)
    const target = path.join(outside, 'a.ts')
    fs.writeFileSync(target, 'export const outside = 1\n')
    fs.utimesSync(target, old, old)
    const link = path.join(repo, '..link')
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    const advised = (result: ReturnType<typeof preReadHandler>): boolean =>
      result.hookType === 'context' && result.context.includes('Verified cross-session evidence exists for this unchanged file')
    try {
      const linked = path.join(link, 'a.ts')
      postReadHandler(readEvent('post_tool_use', 'session-a', linked, repo))
      const throughLink = preReadHandler(readEvent('pre_tool_use', 'session-b', linked, repo))
      expect(advised(throughLink), 'a link that leaves the project must not raise the advisory').toBe(false)

      const inside = path.join(repo, 'inside.ts')
      fs.writeFileSync(inside, 'export const inside = 1\n')
      fs.utimesSync(inside, old, old)
      postReadHandler(readEvent('post_tool_use', 'session-a', inside, repo))
      const inRoot = preReadHandler(readEvent('pre_tool_use', 'session-b', inside, repo))
      expect(advised(inRoot), 'the control: an in-project file still raises the advisory').toBe(true)
    } finally {
      // Removed before the afterEach recursive rm, which would otherwise follow the link into the outside directory.
      if (process.platform === 'win32') fs.rmdirSync(link)
      else fs.unlinkSync(link)
    }
  })

  it('names a command to run and does not say "again" to a session that never read the file', () => {
    const { repo, file } = cachedByAnotherSession('small.ts', 'export function foo(): number {\n  return 1\n}\n')

    const result = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))

    expectHookType(result, 'context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('Verified cross-session evidence exists for this unchanged file')
      expect(result.context).not.toMatch(/\bagain\b/i)
      expect(result.context, 'the advisory must hand over a fenced command that runs as printed').toMatch(/`token-goat (outline|read|section|skeleton|symbol|grep) "[^`]*small\.ts[^`]*`/)
    }
  })
})

describe('the cross-session evidence advisory is not offered to the session that wrote the evidence', () => {
  const advised = (result: ReturnType<typeof preReadHandler>): boolean =>
    result.hookType === 'context' && result.context.includes('Verified cross-session evidence exists for this unchanged file')

  it('Claude Code: a read after a compaction gets no advisory, another session still does', () => {
    // A pre-read books its file for its session, so the control reads a second file the same way.
    const { repo, file } = cachedByAnotherSession('own.ts', 'export const own = 1\n')
    const control = cachedByAnotherSession('control.ts', 'export const control = 1\n')

    const own = preReadHandler(readEvent('pre_tool_use', 'session-a', file, repo))
    const other = preReadHandler(readEvent('pre_tool_use', 'session-b', control.file, control.repo))

    expect(advised(other), 'the control: another session is still offered the evidence').toBe(true)
    expect(advised(own), 'the writing session must not be told its lost read is cross-session evidence').toBe(false)
  })

  // FORMAT-DERIVED: Copilot CLI's postToolUse/preToolUse payloads carry sessionId, cwd, toolName `view` and toolArgs as a JSON string, per the captures in tests/harness_schema_manifest.test.ts and src/bridges/copilot_cli.ts.
  it('Copilot CLI: a view read through the adapter is stamped with its session', async () => {
    const repo = makeRepo()
    const file = path.join(repo, 'own.ts')
    fs.writeFileSync(file, 'export const own = 1\n')
    const earlier = new Date(Date.now() - 3_600_000)
    fs.utimesSync(file, earlier, earlier)
    let relayed: unknown
    const io = { early: (): number => 0, relay: async (_event: string, payload: unknown): Promise<string> => ((relayed = payload), '{}') }
    // Copilot CLI's preToolUse answer has no context channel (the adapter prints `{}` for a hint), so the host's part is the write side: a view read through its adapter must leave evidence stamped with that session.
    const input = JSON.stringify({ sessionId: 'copilot-session-a', workingDirectory: repo, toolName: 'view', toolArgs: JSON.stringify({ path: file }), toolResult: { resultType: 'success', textResultForLlm: 'export const own = 1\n' } })
    await runAdapter('copilot_cli', { event: 'postToolUse', input }, io)
    postReadHandler(buildEvent('post_tool_use', normalizePayload(JSON.parse(JSON.stringify(relayed)) as unknown, 'copilot_cli')))

    expect(findVerifiedFileEvidence(repo, file, 'export const own = 1\n', 'copilot-session-a'), 'the read side skips the writing session').toBeNull()
    expect(findVerifiedFileEvidence(repo, file, 'export const own = 1\n', 'copilot-session-b'), 'the write side stamped the session key').not.toBeNull()
  })
})

describe('the cross-session evidence advisory fails soft', () => {
  it('leaves the normal read path when its evidence lookup throws', () => {
    const { repo, file } = cachedByAnotherSession('small.ts', 'export function foo(): number {\n  return 1\n}\n')
    let lookupReached = false
    vi.mocked(findVerifiedFileEvidence).mockImplementationOnce(() => {
      lookupReached = true
      throw new Error('evidence cache entry is unreadable')
    })

    const result = preReadHandler(readEvent('pre_tool_use', 'session-b', file, repo))

    expect(lookupReached, 'the advisory never made its lookup, so this row proves nothing about the catch').toBe(true)
    expectHookType(result, 'pass')
  })
})
