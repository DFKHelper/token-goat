/** A listing of anchored notes on an index that cannot be opened asks the index once, not once per note: every open used to retry until the WAL deadline, so a listing of N notes waited N times. Opens are counted, never timed. Fixtures: HAND-DERIVED project trees written for this test; the opens counted are the calls to db.ts's getReadDb, wrapped so the real one never runs for the failing path. The session-start rows feed the HookEvent both hosts reach it as: Claude Code's `cwd` (https://code.claude.com/docs/en/hooks) and Copilot CLI's `workingDirectory`, which src/hook_adapters.ts maps onto the same `cwd` before the hook runs. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Db from '../src/db.js'

const probe = vi.hoisted(() => ({ opens: 0, failing: false }))

vi.mock('../src/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Db>()
  return {
    ...actual,
    getReadDb: (dbPath: string) => {
      if (!probe.failing) return actual.getReadDb(dbPath)
      probe.opens++
      throw new Error('db: the index cannot be opened for writing')
    },
  }
})

import { fingerprintContent } from '../src/fingerprint.js'
import type { HookEvent } from '../src/hook_registry.js'
import { sessionStartOutput } from '../src/hooks_session_start.js'
import { findProject } from '../src/project.js'
import { setEntry } from '../src/project_memory.js'
import { clearModuleCaches } from '../src/reset.js'
import { cmdNote } from '../src/text_commands.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string

function anchored(key: string, file: string): void {
  fs.writeFileSync(path.join(root, file), 'export function f() { return 1 }\n')
  setEntry(findProject(root)!.hash, key, `lesson ${key}`, { file, symbol: 'f', sha: fingerprintContent('export function f() { return 1 }') })
}

function listNotes(): string {
  const spy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  try {
    return captureStdout(() => cmdNote('list', undefined, undefined, {}))
  } finally {
    spy.mockRestore()
  }
}

beforeEach(() => {
  clearModuleCaches()
  probe.opens = 0
  probe.failing = false
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-note-unreadable-')))
  fs.mkdirSync(path.join(root, '.git'))
  anchored('first', 'a.ts')
  anchored('second', 'b.ts')
  anchored('third', 'c.ts')
})

afterEach(() => {
  probe.failing = false
  fs.rmSync(root, { recursive: true, force: true })
})

describe('anchored notes on an index that cannot be opened', () => {
  it('note list names every note and opens the index once', () => {
    probe.failing = true
    const text = listNotes()
    for (const key of ['first', 'second', 'third']) expect(text).toContain(`${key}`)
    expect(text).not.toContain('changed since note')
    expect(probe.opens).toBe(1)
  })

  for (const host of ['Claude Code', 'Copilot CLI']) {
    it(`session start on ${host} opens the index once for all notes, besides the indexed-project check`, async () => {
      probe.failing = true
      // Both hosts reach the hook as raw.cwd: Copilot CLI's workingDirectory is mapped onto it by hook_adapters.ts.
      const event: HookEvent = { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId: `probe-${host}`, agentId: undefined, raw: { source: 'startup', cwd: root } }
      const out = await sessionStartOutput(event)
      const text = out.hookType === 'context' ? out.context : ''
      expect(text).toContain('lesson first')
      expect(text).toContain('lesson third')
      // One open asks whether the project was indexed, one serves the notes; asking once per note would make it four.
      expect(probe.opens).toBe(2)
    })
  }
})
