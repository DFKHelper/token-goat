// HAND-DERIVED: a half-written worker-rss-handoff.json counts as empty (a successor starts, the file is rewritten whole), the rolling limit still holds from there, and a file that cannot be replaced starts no successor.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { maybeSpawnRssSuccessor } from '../src/worker.js'

describe('maybeSpawnRssSuccessor with an unreadable handoff file', () => {
  let dir = ''
  let handoff = ''
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-torn-'))
    handoff = path.join(dir, 'worker-rss-handoff.json')
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('starts a successor past a half-written file and leaves a whole one behind', () => {
    fs.writeFileSync(handoff, '{"lastHandoffMs": 12, "handoffTimesta')
    const spawn = vi.fn()
    expect(maybeSpawnRssSuccessor(dir, 100_000, spawn)).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fs.readFileSync(handoff, 'utf8'))).toEqual({ lastHandoffMs: 100_000, handoffTimestampsMs: [100_000] })
  })

  it('treats a file of the wrong shape as empty', () => {
    fs.writeFileSync(handoff, '{"lastHandoffMs":"soon"}')
    const spawn = vi.fn()
    expect(maybeSpawnRssSuccessor(dir, 100_000, spawn)).toBe(true)
  })

  it('keeps the three-per-window limit after the repair', () => {
    fs.writeFileSync(handoff, 'not json')
    const spawn = vi.fn()
    expect(maybeSpawnRssSuccessor(dir, 0, spawn)).toBe(true)
    expect(maybeSpawnRssSuccessor(dir, 30_000, spawn)).toBe(true)
    expect(maybeSpawnRssSuccessor(dir, 60_000, spawn)).toBe(true)
    expect(maybeSpawnRssSuccessor(dir, 90_000, spawn)).toBe(false)
    expect(spawn).toHaveBeenCalledTimes(3)
  })

  it('starts no successor when the unreadable file cannot be replaced', () => {
    fs.mkdirSync(handoff)
    fs.writeFileSync(path.join(handoff, 'x'), 'x')
    const spawn = vi.fn()
    expect(maybeSpawnRssSuccessor(dir, 100_000, spawn)).toBe(false)
    expect(maybeSpawnRssSuccessor(dir, 400_000, spawn)).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('writes the state through a temp file renamed into place, leaving none behind', () => {
    const spawn = vi.fn(() => {
      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    })
    expect(maybeSpawnRssSuccessor(dir, 100_000, spawn)).toBe(true)
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})
