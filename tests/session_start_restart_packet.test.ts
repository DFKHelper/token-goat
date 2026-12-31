// The restart packet of a compaction reaches the session start output, and a sub-agent's restart after compaction leaves the project notes out. Provenance: HAND-DERIVED. Events carry sessionId, agentId and raw.source the way the hook payload does; the notes anchor reader is replaced by a switch that throws only where a test sets it, so the injected failure is at the real unguarded call site, not an invented one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tokenGoatHome } from '../src/disk_cache.js'
import type { HookEvent } from '../src/hook_registry.js'
import { sessionStartOutput } from '../src/hooks_session_start.js'
import type * as NoteAnchor from '../src/note_anchor.js'
import { findProject } from '../src/project.js'
import { setEntry } from '../src/project_memory.js'
import { importSessionState, type SerializedSession } from '../src/session.js'
import { AGENT_SALT_SEPARATOR, saveSessionState, sessionFileStem, SESSIONS_SUBDIR } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'

const notesFault = vi.hoisted(() => ({ throws: false }))
vi.mock('../src/note_anchor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NoteAnchor>()
  return {
    ...actual,
    listingAnchorStatus: (...args: Parameters<typeof actual.listingAnchorStatus>) => {
      if (notesFault.throws) throw new Error('injected: notes anchor read failed')
      return actual.listingAnchorStatus(...args)
    },
  }
})

const SID = 'restart-packet-parent'
const SUB = `${SID}${AGENT_SALT_SEPARATOR}a1`
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url))
const keys: string[] = []
let projectDir = ''

function repoFile(name: string): string {
  return path.join(SRC_DIR, name)
}

function entry(file: string, lastReadAt: number) {
  return { path: file, readCount: 1, lastReadAt, sizeBytes: 10, wasEdited: false }
}

function save(key: string, files: SerializedSession['files']): void {
  importSessionState({ files, hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  saveSessionState(key)
  importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
  keys.push(key)
}

function startEvent(sessionId: string, source: string, agentId?: string): HookEvent {
  return { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId, agentId, raw: { cwd: projectDir, source } } as HookEvent
}

function contextOf(out: HookOutput): string {
  return out.hookType === 'context' ? out.context : ''
}

const REOPEN_PREFIX = 'You last looked at 1 file. Reopen what you need in one call: token-goat read '

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-restart-packet-'))
  fs.writeFileSync(path.join(projectDir, 'package.json'), '{}')
  setEntry(findProject(projectDir)!.hash, 'registry', 'kept note')
})

afterEach(() => {
  for (const k of keys.splice(0)) fs.rmSync(path.join(tokenGoatHome(), SESSIONS_SUBDIR, sessionFileStem(k) + '.json'), { force: true })
  fs.rmSync(projectDir, { recursive: true, force: true })
  notesFault.throws = false
})

describe('sessionStartOutput restart after compaction', () => {
  it("a sub-agent's restart carries its own packet and leaves the project notes out", async () => {
    save(SID, [entry(repoFile('paths.ts'), 3000)])
    save(SUB, [entry(repoFile('resume.ts'), 1000)])
    const context = contextOf(await sessionStartOutput(startEvent(SID, 'compact', 'a1')))
    expect(context).toContain(`${REOPEN_PREFIX}"src/resume.ts"`)
    expect(context).not.toContain('paths.ts')
    expect(context).not.toContain('### Project notes')
    expect(context).not.toContain('kept note')
  })

  it('a main session restart carries the packet and keeps the project notes', async () => {
    save(SID, [entry(repoFile('paths.ts'), 3000)])
    const context = contextOf(await sessionStartOutput(startEvent(SID, 'compact')))
    expect(context).toContain(`${REOPEN_PREFIX}"src/paths.ts"`)
    expect(context).toContain('### Project notes')
    expect(context).toContain('kept note')
  })

  it("a sub-agent's first start keeps the project notes and carries no packet", async () => {
    save(SUB, [entry(repoFile('resume.ts'), 1000)])
    const context = contextOf(await sessionStartOutput(startEvent(SID, 'startup', 'a1')))
    expect(context).toContain('### Project notes')
    expect(context).toContain('kept note')
    expect(context).not.toContain('You last looked at')
  })

  it('a notes read that throws leaves the packet in the answer and does not fail the hook', async () => {
    notesFault.throws = true
    save(SID, [entry(repoFile('paths.ts'), 3000)])
    const out = await sessionStartOutput(startEvent(SID, 'compact'))
    expect(out.hookType).toBe('context')
    expect(contextOf(out)).toContain(`${REOPEN_PREFIX}"src/paths.ts"`)
    expect(contextOf(out)).not.toContain('kept note')
  })
})
