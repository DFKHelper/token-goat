/** The prompt hook names the branch when it changes, not on every prompt: one value, the last branch told, is kept beside the session under the session's own key, and the branch is told again when it differs from it or after a compaction. A set of branches already told would keep quiet on a return from B to A, which the model no longer holds. A store that cannot be read names the branch, as before. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { sessionStateKey } from '../src/hook_registry.js'
import { userPromptSubmitHandler } from '../src/hooks_session.js'
import { clearModuleCaches } from '../src/reset.js'
import { COMPACTED_AT_SUFFIX, sessionSidecarPath } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'

// Provenance: FORMAT-DERIVED gitrepository-layout(5) (`HEAD` holds `ref: refs/heads/<name>`, which the hook reads from disk without a git process); the prompt event has the shape tests/hooks_prompt_task_notification.test.ts uses, with the `cwd` field both hosts send. HAND-DERIVED compaction epochs: fixed numbers, never a clock.
const PROMPT = 'please carry on with the next step'
let repo: string

function head(branch: string): void {
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`)
}

function promptEvent(sessionId: string): HookEvent {
  return { eventName: 'user_prompt_submit', toolName: undefined, toolInput: {}, sessionId, agentId: undefined, raw: { prompt: PROMPT, cwd: repo } }
}

function said(out: HookOutput): string {
  return JSON.stringify(out)
}

function sid(): string {
  return `br${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function setHarness(name: string | undefined): void {
  if (name === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = name
  clearModuleCaches()
}

/** Each call builds its own event: a hook may rewrite the one it is given. */
async function prompt(s: string): Promise<string> {
  return said(await userPromptSubmitHandler(promptEvent(s)))
}

beforeEach(() => {
  clearModuleCaches()
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-branch-once-'))
  for (const part of ['objects', 'refs']) fs.mkdirSync(path.join(repo, '.git', part), { recursive: true })
  head('main')
})

afterEach(() => {
  setHarness(undefined)
  fs.rmSync(repo, { recursive: true, force: true })
})

for (const host of ['claudecode', 'copilot_cli']) {
  describe(`the branch line on ${host}`, () => {
    beforeEach(() => setHarness(host))

    it('names the branch on the first prompt and not on the next one', async () => {
      const s = sid()
      expect(await prompt(s)).toContain('branch: main')
      expect(await prompt(s)).not.toContain('branch: main')
      expect(await prompt(s)).not.toContain('branch: main')
    })

    it('names a branch again when it changes, and a return to an earlier one too', async () => {
      const s = sid()
      expect(await prompt(s)).toContain('branch: main')
      head('feature/b')
      expect(await prompt(s)).toContain('branch: feature/b')
      expect(await prompt(s)).not.toContain('branch: feature/b')
      head('main')
      expect(await prompt(s)).toContain('branch: main')
      expect(await prompt(s)).not.toContain('branch: main')
    })

    it('names the branch again after a compaction', async () => {
      const s = sid()
      const stamp = sessionSidecarPath(sessionStateKey(promptEvent(s)), COMPACTED_AT_SUFFIX)
      expect(stamp).not.toBeNull()
      expect(await prompt(s)).toContain('branch: main')
      fs.mkdirSync(path.dirname(stamp as string), { recursive: true })
      fs.writeFileSync(stamp as string, '1000')
      expect(await prompt(s)).toContain('branch: main')
      expect(await prompt(s)).not.toContain('branch: main')
      fs.writeFileSync(stamp as string, '2000')
      expect(await prompt(s)).toContain('branch: main')
    })

    it('keeps each session to its own value', async () => {
      const a = sid()
      const b = sid()
      expect(await prompt(a)).toContain('branch: main')
      expect(await prompt(b)).toContain('branch: main')
      expect(await prompt(a)).not.toContain('branch: main')
    })
  })
}

describe('the stored branch', () => {
  it('is one file per session, written when the branch changes and not otherwise', async () => {
    const s = sid()
    await prompt(s)
    const dir = path.dirname(sessionSidecarPath(sessionStateKey(promptEvent(s)), COMPACTED_AT_SUFFIX) as string)
    const mine = (): string[] => fs.readdirSync(dir).filter((f) => f.includes(s) && f.includes('branch'))
    expect(mine()).toHaveLength(1)
    const file = path.join(dir, mine()[0] as string)
    const old = new Date(1_000_000)
    fs.utimesSync(file, old, old)
    await prompt(s)
    await prompt(s)
    expect(fs.statSync(file).mtimeMs).toBe(old.getTime())
    expect(mine()).toHaveLength(1)
    head('other')
    await prompt(s)
    expect(fs.statSync(file).mtimeMs).not.toBe(old.getTime())
    expect(mine()).toHaveLength(1)
  })

  it('names the branch every time when the store cannot be read', async () => {
    const s = sid()
    await prompt(s)
    const dir = path.dirname(sessionSidecarPath(sessionStateKey(promptEvent(s)), COMPACTED_AT_SUFFIX) as string)
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.includes(s) && f.includes('branch')) as string)
    fs.rmSync(file, { force: true })
    fs.mkdirSync(file)
    expect(await prompt(s)).toContain('branch: main')
    expect(await prompt(s)).toContain('branch: main')
  })
})
