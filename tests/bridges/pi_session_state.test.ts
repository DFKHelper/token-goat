/** The pi bridge names a session by its own session file, so two sessions of one project and one day get two state files, and a session keeps its name through a compaction. The hook library is a recording fake: the bridge's own wire output is what is under test. Fixture provenance: HAND-DERIVED. The file names follow pi's `<timestamp>_<uuid>.jsonl` shape, unverified against a captured pi run. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it } from 'vitest'

import { PI_EXTENSION_SCRIPT } from '../../src/bridges/pi.js'
import { expandShortPath } from '../../src/paths.js'
import { sessionFileStem } from '../../src/session_store.js'

type Call = { event: string; payload: Record<string, unknown> }
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

const FIRST_FILE = 'C:\\Users\\u\\.pi\\agent\\sessions\\--C--proj--\\2026-12-28T10-00-00-000Z_0198f3a2-7b1c-7d2e-9a40-123456789abc.jsonl'
const SECOND_FILE = 'C:\\Users\\u\\.pi\\agent\\sessions\\--C--proj--\\2026-12-28T10-05-00-000Z_0198f3a2-9c4d-7e11-8b52-abcdef012345.jsonl'
const POSIX_FILE = '/home/u/.pi/agent/sessions/--proj--/2026-12-28T10-00-00-000Z_0198f3a2-7b1c-7d2e-9a40-123456789abc.jsonl'

/** Loads the pi extension against a recording hook library and returns its handlers and every call it made. */
async function loadPi(answers: Record<string, string> = {}): Promise<{ handlers: Record<string, Handler>; calls: Call[]; sent: unknown[] }> {
  const dir = expandShortPath(mkdtempSync(join(tmpdir(), 'tg-pi-session-')).replace(/\\/g, '/'))
  tempDirs.push(dir)
  const key = `__piCalls_${Math.random().toString(36).slice(2)}`
  const calls: Call[] = []
  ;(globalThis as Record<string, unknown>)[key] = { calls, answers }
  mkdirSync(join(dir, 'bin'))
  const entryPath = join(dir, 'bin', 'token-goat.mjs')
  writeFileSync(entryPath, '', 'utf8')
  writeFileSync(join(dir, 'bin', 'token-goat-hook.mjs'), `export async function relayInProcess(event, payload) { const s = globalThis[${JSON.stringify(key)}]; s.calls.push({ event, payload }); return s.answers[event] ?? '' }\n`, 'utf8')
  writeFileSync(join(dir, 'token-goat-entry.json'), JSON.stringify({ entryPath }), 'utf8')
  const code = transformSync(PI_EXTENSION_SCRIPT, { loader: 'ts', format: 'esm' }).code
  const extPath = join(dir, 'extension.mjs')
  writeFileSync(extPath, code, 'utf8')
  const handlers: Record<string, Handler> = {}
  const sent: unknown[] = []
  const mod = (await import(pathToFileURL(extPath).href)) as { default: (pi: unknown) => void }
  mod.default({ on: (name: string, handler: Handler) => { handlers[name] = handler }, sendMessage: (...args: unknown[]) => { sent.push(args) } })
  return { handlers, calls, sent }
}

const sessionIdOf = (call: Call | undefined): string => String(call?.payload['session_id'])

async function readOnce(handlers: Record<string, Handler>, cwd: string): Promise<void> {
  await handlers['tool_call']!({ toolName: 'read', input: { path: join(cwd, 'a.txt') } }, { cwd })
}

describe('pi session ids', () => {
  it('two sessions of one project and one day get two state files', async () => {
    const { handlers, calls } = await loadPi()
    const cwd = tmpdir()
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => FIRST_FILE } })
    await readOnce(handlers, cwd)
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => SECOND_FILE } })
    await readOnce(handlers, cwd)
    expect(calls).toHaveLength(2)
    expect(sessionIdOf(calls[0])).not.toBe(sessionIdOf(calls[1]))
    expect(sessionFileStem(sessionIdOf(calls[0]))).not.toBe(sessionFileStem(sessionIdOf(calls[1])))
  })

  it('names the session by the file name without its ending, on either kind of path', async () => {
    const { handlers, calls } = await loadPi()
    const cwd = tmpdir()
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => FIRST_FILE } })
    await readOnce(handlers, cwd)
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => POSIX_FILE } })
    await readOnce(handlers, cwd)
    expect(sessionIdOf(calls[0])).toBe('pi-2026-12-28T10-00-00-000Z_0198f3a2-7b1c-7d2e-9a40-123456789abc')
    expect(sessionIdOf(calls[1])).toBe('pi-2026-12-28T10-00-00-000Z_0198f3a2-7b1c-7d2e-9a40-123456789abc')
  })

  it('gives a session with no file, or a path with no name, a fresh random id at each start', async () => {
    const { handlers, calls } = await loadPi()
    const cwd = tmpdir()
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => undefined } })
    await readOnce(handlers, cwd)
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => undefined } })
    await readOnce(handlers, cwd)
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => '/sessions/.jsonl' } })
    await readOnce(handlers, cwd)
    const ids = calls.map(sessionIdOf)
    expect(new Set(ids).size).toBe(3)
    for (const id of ids) {
      expect(id).not.toBe(`pi-${process.pid}`)
      expect(id).toMatch(/^pi-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    }
  })

  it('keeps the id of a session that has a file when the same file starts again', async () => {
    const { handlers, calls } = await loadPi()
    const cwd = tmpdir()
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => FIRST_FILE } })
    await readOnce(handlers, cwd)
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => FIRST_FILE } })
    await readOnce(handlers, cwd)
    expect(sessionIdOf(calls[0])).toBe(sessionIdOf(calls[1]))
  })

  it('keeps one name through a compaction: before, during and after', async () => {
    const { handlers, calls } = await loadPi()
    const cwd = tmpdir()
    await handlers['session_start']!({}, { cwd, sessionManager: { getSessionFile: () => FIRST_FILE } })
    await readOnce(handlers, cwd)
    await handlers['session_before_compact']!({}, {})
    await handlers['session_compact']!({}, {})
    await readOnce(handlers, cwd)
    expect(calls.map((c) => c.event)).toEqual(['pre_tool_use', 'pre_compact', 'pre_tool_use'])
    expect(new Set(calls.map(sessionIdOf)).size).toBe(1)
    expect(sessionIdOf(calls[1])).toBe('pi-2026-12-28T10-00-00-000Z_0198f3a2-7b1c-7d2e-9a40-123456789abc')
  })
})
