import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { normalizePayload } from '../src/hooks_cli.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath } from '../src/paths.js'
import { buildEvent } from '../src/relay.js'
import { getFileLineRanges, wasFileFullyReadThisSession, wasFileReadThisSession } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// HAND-DERIVED: the host classes by whether a post event for the file-read tool reaches token-goat. Hermes answers post events only through its transform_tool_result plugin, which skips a non-string result and one over 1 MiB (src/bridges/hermes_plugin.ts, HERMES_RESULT_MAX_BYTES and _transform_tool_result), so a Read there can finish with no post event; Claude Code installs PostToolUse for every tool a post handler is registered for (src/install.ts, toolMatcherFor).
const LOG = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} of a plain text log with enough padding to be large`).join('\n')

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function makeFile(text = LOG): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-read-post-hosts-')))
  dirs.push(root)
  const file = path.join(root, 'run.log')
  fs.writeFileSync(file, text)
  return file
}

function preRead(sid: string, file: string, window?: [number, number]): void {
  loadSessionState(sid)
  try {
    const input = window === undefined ? { file_path: file } : { file_path: file, offset: window[0], limit: window[1] - window[0] + 1 }
    preReadHandler(buildEvent('pre_tool_use', normalizePayload({ tool_name: 'Read', tool_input: input, session_id: sid }, 'claude')))
  } finally {
    saveSessionState(sid)
  }
}

const sid = (): string => `s-read-post-hosts-${process.pid}-${Math.random().toString(36).slice(2)}`

describe('a Read counts once its post event arrives, except on a host that sends none', () => {
  it('a host with a post event: the pre event alone books nothing the model holds', () => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
    const file = makeFile('alpha\nbeta\n')
    const s = sid()
    preRead(s, file)
    loadSessionState(s)
    expect(wasFileReadThisSession(file)).toBe(false)
    expect(wasFileFullyReadThisSession(file)).toBe(false)
  })

  it('a host without one: the pre event books the whole read at once', () => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'hermes')
    const file = makeFile('alpha\nbeta\n')
    const s = sid()
    preRead(s, file)
    loadSessionState(s)
    expect(wasFileReadThisSession(file)).toBe(true)
    expect(wasFileFullyReadThisSession(file)).toBe(true)
  })

  it('a host without one: a ranged read books its window at once', () => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'hermes')
    const file = makeFile()
    const s = sid()
    preRead(s, file, [1, 40])
    loadSessionState(s)
    expect(wasFileReadThisSession(file)).toBe(true)
    expect(getFileLineRanges(file).length).toBeGreaterThan(0)
  })

  it('a host with a post event: a ranged read holds its window until the post event', () => {
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
    const file = makeFile()
    const s = sid()
    preRead(s, file, [1, 40])
    loadSessionState(s)
    expect(getFileLineRanges(file).length).toBe(0)
  })
})
