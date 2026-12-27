// HAND-DERIVED: the 24-hour known-roots sweep keeps its last run on disk, so a daemon that starts after the sweep ran does not sweep again; a stamp in the future (clock moved back) counts as never run.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { sweepKnownRoots } = vi.hoisted(() => ({ sweepKnownRoots: vi.fn() }))
vi.mock('../src/index_prune.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), sweepKnownRoots }))

import { runWorkerLoop } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

const ONE_DAY_MS = 86_400_000
let dir = ''

function stampPath(): string {
  return path.join(dir, 'queue', 'known-roots-sweep.json')
}

async function runTwoCycles(): Promise<void> {
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  let clock = 0
  let checks = 0
  await runWorkerLoop(dir, 1, () => ++checks > 2, {
    pidFileGraceMs: 60_000,
    idleExitMs: 600_000,
    rssRetireBytes: 0,
    memoryRssBytes: () => 0,
    maxLifetimeMs: 600_000,
    maxRssBytes: Number.MAX_SAFE_INTEGER,
    clockMs: () => (clock += 1),
    rssBytes: () => 0,
  })
}

describe('the known-roots sweep clock', () => {
  beforeEach(() => {
    sweepKnownRoots.mockReset()
    sweepKnownRoots.mockReturnValue({ flaggedRoots: [] })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-clock-'))
    fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('sweeps on a first run and writes the time of the run to disk', async () => {
    await runTwoCycles()
    expect(sweepKnownRoots).toHaveBeenCalledTimes(1)
    const stamp = JSON.parse(fs.readFileSync(stampPath(), 'utf8')) as { lastMs: number }
    expect(Math.abs(Date.now() - stamp.lastMs)).toBeLessThan(ONE_DAY_MS)
  })

  it('does not sweep again in a daemon started after a recent run', async () => {
    fs.writeFileSync(stampPath(), JSON.stringify({ lastMs: Date.now() - 1000 }))
    await runTwoCycles()
    expect(sweepKnownRoots).not.toHaveBeenCalled()
  })

  it('sweeps when the last run is over a day old', async () => {
    fs.writeFileSync(stampPath(), JSON.stringify({ lastMs: Date.now() - 2 * ONE_DAY_MS }))
    await runTwoCycles()
    expect(sweepKnownRoots).toHaveBeenCalledTimes(1)
  })

  it('treats a stamp in the future as never run, and repairs it', async () => {
    fs.writeFileSync(stampPath(), JSON.stringify({ lastMs: Date.now() + 30 * ONE_DAY_MS }))
    await runTwoCycles()
    expect(sweepKnownRoots).toHaveBeenCalledTimes(1)
    const stamp = JSON.parse(fs.readFileSync(stampPath(), 'utf8')) as { lastMs: number }
    expect(stamp.lastMs).toBeLessThan(Date.now() + ONE_DAY_MS)
  })

  it('treats an unreadable stamp as never run', async () => {
    fs.writeFileSync(stampPath(), '{"lastMs": 17')
    await runTwoCycles()
    expect(sweepKnownRoots).toHaveBeenCalledTimes(1)
  })
})
