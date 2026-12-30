/** `recent`, `cost --session`, `resume` and `findLatestSessionId` read the SAVED session, not the memory of a command-line process (which is always empty). Fixtures: HAND-DERIVED (sessions are written by the real saveSessionState path the hooks use, then read back by the commands in a state with empty session maps, as a new process would have). */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// statSync answers ENOENT for any file whose path ends with an entry of `names` (a file swept between the listing and its stat); everything else is the real call.
const vanished = vi.hoisted(() => ({ names: new Set<string>(), all: false }))
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (vanished.all || [...vanished.names].some((n) => String(p).endsWith(n))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return (real.statSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof real.statSync
  return { ...real, statSync, default: { ...real, statSync } }
})

import { cmdCost, cmdResume } from '../src/cache_session_commands.js'
import { findLatestSessionId } from '../src/compact.js'
import { exportSessionState, importSessionState, recordFileEdit, recordFileRead } from '../src/session.js'
import { loadSessionState, saveSessionState, SESSIONS_SUBDIR } from '../src/session_store.js'
import { cmdRecent } from '../src/text_commands.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Captured before any test touched the session maps: each readAs stands in for one hook process, which starts with empty maps.
const EMPTY_STATE = JSON.parse(JSON.stringify(exportSessionState()))

let tmpHome: string
let prevHome: string | undefined
let prevSessionId: string | undefined
let lines: string[]
let writeSpy: WriteSpy

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  prevSessionId = process.env['CLAUDE_CODE_SESSION_ID']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-saved-session-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  delete process.env['CLAUDE_CODE_SESSION_ID']
  vanished.names.clear()
  vanished.all = false
  lines = []
  writeSpy = spyOnWrite(process.stdout, lines)
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
})

afterEach(() => {
  writeSpy.mockRestore()
  vi.restoreAllMocks()
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  if (prevSessionId === undefined) delete process.env['CLAUDE_CODE_SESSION_ID']
  else process.env['CLAUDE_CODE_SESSION_ID'] = prevSessionId
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

const out = (): string => lines.join('')

/** Save one session the way a hook process does, then return to empty maps like a fresh command-line process. */
function saveAs(key: string, reads: string[], edits: string[] = [], mtimeSec?: number): void {
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  loadSessionState(key)
  for (const f of reads) recordFileRead(f)
  for (const f of edits) recordFileEdit(f)
  saveSessionState(key)
  importSessionState(JSON.parse(JSON.stringify(EMPTY_STATE)))
  if (mtimeSec !== undefined) {
    const sessionsDir = path.join(tmpHome, SESSIONS_SUBDIR)
    for (const f of fs.readdirSync(sessionsDir)) {
      if (f.startsWith(key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 20)) && f.endsWith('.json')) fs.utimesSync(path.join(sessionsDir, f), mtimeSec, mtimeSec)
    }
  }
}

describe('recent lists the saved session', () => {
  it('lists files with the edited tag in a new process, named by the caller id', () => {
    saveAs('sess-old', ['/proj/old.ts'], [], 1_000_000)
    saveAs('sess-new', ['/proj/a.ts', '/proj/a.ts', '/proj/b.ts'], ['/proj/b.ts'], 2_000_000)
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-old'
    cmdRecent(undefined, {})
    const text = out()
    expect(text).toContain('old.ts')
    expect(text).not.toContain('a.ts')
    expect(text).not.toContain('most recent session')
  })

  it('lists counts in JSON and keeps entries and scope', () => {
    saveAs('sess-one', ['/proj/a.ts', '/proj/a.ts', '/proj/b.ts'], ['/proj/b.ts'])
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-one'
    cmdRecent(undefined, { json: true })
    const parsed = JSON.parse(out()) as { entries: Array<{ path: string; readCount: number; wasEdited: boolean }>; scope: string }
    expect(parsed.scope).toBe('current-session')
    const a = parsed.entries.find((e) => e.path.endsWith('a.ts'))
    const b = parsed.entries.find((e) => e.path.endsWith('b.ts'))
    expect(a?.readCount).toBe(2)
    expect(b?.wasEdited).toBe(true)
  })

  it('tags an edited file in the text output', () => {
    saveAs('sess-one', ['/proj/b.ts'], ['/proj/b.ts'])
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-one'
    cmdRecent(undefined, {})
    expect(out()).toMatch(/b\.ts\s+\[edited\]/)
  })

  it('with no id takes the newest saved session and says so in the header', () => {
    saveAs('sess-old', ['/proj/old.ts'], [], 1_000_000)
    saveAs('sess-new', ['/proj/new.ts'], [], 2_000_000)
    cmdRecent(undefined, {})
    const text = out()
    expect(text).toContain('new.ts')
    expect(text).not.toContain('old.ts')
    expect(text).toContain('most recent session')
  })

  it('names the scope in JSON when the newest session was used', () => {
    saveAs('sess-new', ['/proj/new.ts'])
    cmdRecent(undefined, { json: true })
    expect((JSON.parse(out()) as { scope: string }).scope).toBe('most-recent-session')
  })

  it('says no session was found, never "no files", when nothing is saved', () => {
    cmdRecent(undefined, {})
    expect(out()).toMatch(/no (saved )?session/i)
    expect(out()).not.toContain('No files read')
  })

  it('includes the reads of a subagent of the caller session', () => {
    saveAs('sess-parent', ['/proj/parent.ts'])
    saveAs('sess-parent:agent:agent-one-1111', ['/proj/child.ts'])
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-parent'
    cmdRecent(undefined, {})
    expect(out()).toContain('parent.ts')
    expect(out()).toContain('child.ts')
  })

  it('still uses files held in memory by a hook-process caller', () => {
    recordFileRead('/proj/live.ts')
    cmdRecent(undefined, {})
    expect(out()).toContain('live.ts')
  })
})

describe('cost --session reads the caller session', () => {
  it('reports the older session when the caller id names it', () => {
    saveAs('sess-old', ['/proj/old.ts'], [], 1_000_000)
    saveAs('sess-new', ['/proj/n1.ts', '/proj/n2.ts'], [], 2_000_000)
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-old'
    cmdCost({ session: true, json: true })
    const parsed = JSON.parse(out()) as { session: boolean; sessionId: string; totalFiles: number }
    expect(parsed.sessionId).toBe('sess-old')
    expect(parsed.totalFiles).toBe(1)
  })

  it('keeps the newest session and says "most recent session" when the id has no record', () => {
    saveAs('sess-old', ['/proj/old.ts'], [], 1_000_000)
    saveAs('sess-new', ['/proj/n1.ts'], [], 2_000_000)
    process.env['CLAUDE_CODE_SESSION_ID'] = 'sess-unknown'
    cmdCost({ session: true })
    expect(out()).toContain('sess-new')
    expect(out()).toContain('most recent session')
  })

  it('with no id keeps the newest session, JSON keys unchanged', () => {
    saveAs('sess-new', ['/proj/n1.ts'])
    cmdCost({ session: true, json: true })
    expect(Object.keys(JSON.parse(out()) as object).sort()).toEqual(['session', 'sessionId', 'totalBytes', 'totalFiles', 'totalReads'])
  })
})

describe('findLatestSessionId skips only a vanished file', () => {
  function seedThree(): void {
    const dir = path.join(tmpHome, SESSIONS_SUBDIR)
    fs.mkdirSync(dir, { recursive: true })
    for (const [name, t] of [['a-first', 100], ['b-middle', 300], ['c-last', 200]] as const) {
      fs.writeFileSync(path.join(dir, `${name}.json`), '{}')
      fs.utimesSync(path.join(dir, `${name}.json`), t, t)
    }
  }

  it('answers the newest when the first listed file is gone', () => {
    seedThree()
    vanished.names.add('a-first.json')
    expect(findLatestSessionId()).toBe('b-middle')
  })

  it('answers the newest when a middle file is gone', () => {
    seedThree()
    vanished.names.add('b-middle.json')
    expect(findLatestSessionId()).toBe('c-last')
  })

  it('answers null when every file is gone', () => {
    seedThree()
    vanished.all = true
    expect(findLatestSessionId()).toBeNull()
  })
})

describe('resume with a wrong id lists recent sessions', () => {
  it('prints up to five ids, newest first, with their time', async () => {
    for (let i = 1; i <= 6; i++) saveAs(`sess-${i}`, [`/proj/f${i}.ts`], [], i * 1_000_000)
    const err = await cmdResume({ sessionId: 'no-such-session' }).then(() => '', (e: Error) => e.message)
    const idx = [6, 5, 4, 3, 2].map((i) => err.indexOf(`sess-${i}`))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
    expect(err).not.toContain('sess-1')
    expect(err).toMatch(/\d{4}-\d{2}-\d{2}/)
  })

  it('says so when there are no sessions at all', async () => {
    const err = await cmdResume({ sessionId: 'no-such-session' }).then(() => '', (e: Error) => e.message)
    expect(err).toMatch(/no sessions? (are )?saved|no saved sessions/i)
  })
})
