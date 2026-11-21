// The cross-session evidence advisory is the weakest thing the pre-read hook can say, so it never replaces what a gate would say about the same file.
// PROVENANCE: HAND-DERIVED. Each file is written here so its gate's trigger holds by construction (a lock file's name, a markdown file of at least 4000 bytes with three headings, a plain file just over the 100 KB large-file line and under the 128 KiB evidence cap), and the expected gate text is the substring the sibling tests in tests/hooks_read.test.ts assert for the same input with the advisory off.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { findVerifiedFileEvidence } from '../src/evidence_cache.js'
import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { expectHookType } from './helpers/hook-output.js'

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
