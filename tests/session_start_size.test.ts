import type * as NodeFs from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { measureSessionStart } from '../src/session_start_size.js'

// Resolving stats once; the second stat is the size read, failing with `code` (and the stream open with `readPath`).
const vanish = vi.hoisted(() => ({ path: null as string | null, calls: 0, at: 2, code: 'ENOENT', readPath: null as string | null }))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof NodeFs>()
  const statSync = ((file: NodeFs.PathLike, options?: NodeFs.StatSyncOptions) => {
    if (vanish.path !== null && String(file) === vanish.path) {
      vanish.calls += 1
      if (vanish.calls === vanish.at) throw Object.assign(new Error(`${vanish.code}: transcript`), { code: vanish.code })
    }
    return original.statSync(file, options)
  }) as typeof NodeFs.statSync
  const createReadStream = ((file: NodeFs.PathLike, options?: Parameters<typeof NodeFs.createReadStream>[1]) => {
    const stream = original.createReadStream(file, options)
    if (vanish.readPath !== null && String(file) === vanish.readPath) {
      stream.destroy(Object.assign(new Error(`${vanish.code}: transcript`), { code: vanish.code }))
    }
    return stream
  }) as typeof NodeFs.createReadStream
  return { ...original, statSync, createReadStream }
})

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-session-size-'))
})

afterEach(() => {
  vanish.path = null
  vanish.calls = 0
  vanish.at = 2
  vanish.code = 'ENOENT'
  vanish.readPath = null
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

// HAND-DERIVED: the error codes Node raises for a file the OS will not open or stat; the notes are the plain reasons the code returns.
describe('measureSessionStart: a transcript the OS will not read', () => {
  const cases: [string, string][] = [
    ['EPERM', 'transcript cannot be read: permission denied'],
    ['EACCES', 'transcript cannot be read: permission denied'],
    ['EBUSY', 'transcript is locked by another process'],
  ]

  it.each(cases)('a %s on the size read is unmeasured with a plain note, and does not throw', async (code, note) => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { input_tokens: 5 }))
    vanish.path = file
    vanish.code = code
    const start = await measureSessionStart(dir, file)
    expect(start.transcript_bytes).toBeNull()
    expect(start.note).toBe(note)
  })

  it.each(cases)('a %s on opening the transcript is unmeasured with a plain note, and does not throw', async (code, note) => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { input_tokens: 5 }))
    vanish.readPath = file
    vanish.code = code
    const start = await measureSessionStart(dir, file)
    expect(start.transcript_bytes).toBeNull()
    expect(start.note).toBe(note)
  })

  it('a Copilot events log the OS will not stat is unmeasured with a plain note, and does not throw', async () => {
    const sessionDir = path.join(dir, 'copilot-session')
    fs.mkdirSync(sessionDir)
    const file = path.join(sessionDir, 'events.jsonl')
    fs.writeFileSync(file, '')
    vanish.path = file
    vanish.at = 3
    vanish.code = 'EACCES'
    const start = await measureSessionStart(dir, file)
    expect(start.host).toBeNull()
    expect(start.note).toBe('transcript cannot be read: permission denied')
  })

  it('an error other than the OS refusals on opening the transcript still propagates', async () => {
    const file = path.join(dir, 'session.jsonl')
    fs.writeFileSync(file, assistantLine('m1', { input_tokens: 5 }))
    vanish.readPath = file
    vanish.code = 'EIO'
    await expect(measureSessionStart(dir, file)).rejects.toThrow('EIO')
  })
})
