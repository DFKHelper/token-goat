import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempDir } from './helpers/temp-config.js'

// HAND-DERIVED: a marker whose mtime is ahead of the clock (a clock set back, a restored backup, a synced folder) has a negative age; the files are stamped with fs.utimesSync, no real clock is changed.
const HOUR_S = 3600
let dir: string
let stderr: string[]

function stamp(file: string, offsetSeconds: number): void {
  const t = Date.now() / 1000 + offsetSeconds
  fs.utimesSync(file, t, t)
}

beforeEach(() => {
  vi.resetModules()
  dir = tempDir()
  stderr = []
  vi.stubEnv('TG_SESSION_START_DEFER_WORKER', '1')
  vi.stubEnv('TOKEN_GOAT_NO_WORKER_SPAWN', '')
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('a marker dated in the future is expired, not fresh', () => {
  it('markerAgeMs reports a future-dated marker as expired and a new one as young', async () => {
    const { touchMarker, markerPath, markerAgeMs } = await import('../src/hook_ipc.js')
    touchMarker('probe', 'x', dir)
    expect(markerAgeMs('probe', dir)).toBeLessThan(60_000)
    stamp(markerPath('probe', dir), HOUR_S)
    expect(markerAgeMs('probe', dir)).toBe(Infinity)
  })

  it('ensureWorkerAlive checks again when the health marker is future-dated', async () => {
    const { ensureWorkerAlive } = await import('../src/worker_lifecycle.js')
    const marker = path.join(dir, 'worker-healthcheck.marker')
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.writeFileSync(marker, '')
    stamp(marker, HOUR_S)
    ensureWorkerAlive(dir)
    expect(stderr.join('')).toContain('TG_WORKER_WAKE_V1')
  })

  it('ensureWorkerAlive still skips the check when the health marker is recent', async () => {
    const { ensureWorkerAlive } = await import('../src/worker_lifecycle.js')
    const marker = path.join(dir, 'worker-healthcheck.marker')
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.writeFileSync(marker, '')
    ensureWorkerAlive(dir)
    expect(stderr.join('')).not.toContain('TG_WORKER_WAKE_V1')
  })
})
