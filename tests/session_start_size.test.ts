import type * as NodeFs from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { measureSessionStart } from '../src/session_start_size.js'

// Resolving an explicit path stats it once; the second stat is the size read, which fails as a transcript removed in between does.
const vanish = vi.hoisted(() => ({ path: null as string | null, calls: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof NodeFs>()
  const statSync = ((file: NodeFs.PathLike, options?: NodeFs.StatSyncOptions) => {
    if (vanish.path !== null && String(file) === vanish.path) {
      vanish.calls += 1
      if (vanish.calls === 2) throw Object.assign(new Error('ENOENT: transcript removed'), { code: 'ENOENT' })
    }
    return original.statSync(file, options)
  }) as typeof NodeFs.statSync
  return { ...original, statSync }
})

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-size-'))
})

afterEach(() => {
  vanish.path = null
  vanish.calls = 0
  fs.rmSync(dir, { recursive: true, force: true })
})

// HAND-DERIVED from the transcript line shape scanClaudeTranscript reads: a JSON line whose message carries a usage object.
function assistantLine(id: string, usage: Record<string, unknown>): string {
  return `${JSON.stringify({ type: 'assistant', message: { id, usage } })}\n`
}

describe('measureSessionStart: usage records without token counts', () => {
  it('a usage record with no token count leaves the window unmeasured, not counted as zero', async () => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { service_tier: 'standard' }))
    const start = await measureSessionStart(dir, file)
    expect(start.now_tokens).toBeNull()
    expect(start.note).toBe('no usage record in the transcript')
  })

  it('a later usage record with no token count does not replace the last measured request', async () => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { input_tokens: 1200 }) + assistantLine('m2', { service_tier: 'standard' }))
    const start = await measureSessionStart(dir, file)
    expect(start.now_tokens).toBe(1200)
  })
})

describe('measureSessionStart: a transcript that vanishes', () => {
  it('a transcript removed between resolving it and sizing it is unmeasured with a note, and does not throw', async () => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { input_tokens: 5 }))
    vanish.path = file
    const start = await measureSessionStart(dir, file)
    expect(start.transcript_bytes).toBeNull()
    expect(start.note).toBe('transcript vanished before it was measured')
  })
})
