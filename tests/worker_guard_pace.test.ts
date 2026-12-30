// The hard memory guard reads at the queue-poll pace while the worker is idle and at the fast pace only around a batch. Provenance: HAND-DERIVED, the fast pace is the RETIRE_PROBE_INTERVAL_MS of 100 declared in src/worker.ts and the poll interval below is chosen above it; the timers are injected fakes, so no row waits on the clock and every count comes from the order of events the loop produced.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { dirtyQueuePathFor } from '../src/dirty_queue.js'
import { runWorkerLoop, type GuardTimers, type WorkerRetirePolicy } from '../src/worker.js'

const POLL_MS = 150
const FAST_MS = 100
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    closeDb(path.join(d, 'global.db'))
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-guard-pace-'))
  dirs.push(dir)
  fs.mkdirSync(path.dirname(dirtyQueuePathFor(dir)), { recursive: true })
  return dir
}

interface Recorder {
  events: string[]
  timers: GuardTimers
  live: () => number
  maxLive: () => number
}

function recorder(): Recorder {
  const events: string[] = []
  const alive = new Set<object>()
  let max = 0
  const timers: GuardTimers = {
    setInterval: (_fn, ms) => {
      const handle = {}
      alive.add(handle)
      max = Math.max(max, alive.size)
      events.push(`set ${ms}`)
      return handle
    },
    clearInterval: (handle) => {
      alive.delete(handle as object)
      events.push('clear')
    },
  }
  return { events, timers, live: () => alive.size, maxLive: () => max }
}

function policy(rec: Recorder, rssBytes: () => number): WorkerRetirePolicy {
  let clock = 0
  return {
    pidFileGraceMs: 60_000,
    idleExitMs: 60_000,
    rssRetireBytes: 0,
    memoryRssBytes: () => 0,
    maxLifetimeMs: 60_000,
    maxRssBytes: 1_000_000,
    clockMs: () => (clock += 1_000),
    rssBytes,
    guardTimers: rec.timers,
  }
}

describe('hard memory guard pace', () => {
  it('reads once and goes fast before a batch, slow again after it, with one timer at a time', async () => {
    const dir = scratch()
    const rec = recorder()
    let cycles = 0
    await runWorkerLoop(dir, POLL_MS, () => ++cycles > 2, policy(rec, () => {
      rec.events.push('read')
      return 0
    }))
    // The first read of a cycle comes before the fast timer is set: memory already over the limit stops the batch at once.
    const firstFast = rec.events.indexOf(`set ${FAST_MS}`)
    expect(firstFast, rec.events.join(' | ')).toBeGreaterThan(0)
    expect(rec.events.slice(firstFast - 2, firstFast + 1)).toEqual(['read', 'clear', `set ${FAST_MS}`])
    expect(rec.events[0]).toBe(`set ${POLL_MS}`)
    rec.events.forEach((event, i) => {
      if (event !== `set ${FAST_MS}`) return
      expect(rec.events.slice(i + 1, i + 3), `fast timer at ${i}`).toEqual(['clear', `set ${POLL_MS}`])
    })
    expect(rec.maxLive()).toBe(1)
    expect(rec.live()).toBe(0)
  })

  it('returns to the slow pace when the pre-batch read throws', async () => {
    const dir = scratch()
    const rec = recorder()
    let reads = 0
    let cycles = 0
    await runWorkerLoop(dir, POLL_MS, () => ++cycles > 2, policy(rec, () => {
      reads += 1
      if (reads === 1) throw new Error('rss unreadable')
      return 0
    }))
    expect(rec.events[0]).toBe(`set ${POLL_MS}`)
    // The throw came before the fast timer was set; the loop still ended on the slow timer and cleared it.
    const sets = rec.events.filter((e) => e.startsWith('set '))
    expect(sets.at(-1), rec.events.join(' | ')).toBe(`set ${POLL_MS}`)
    expect(rec.events.at(-1)).toBe('clear')
    expect(rec.maxLive()).toBe(1)
    expect(rec.live()).toBe(0)
  })
})
