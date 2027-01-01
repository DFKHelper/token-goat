import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { maybeSpawnRssSuccessor } from '../src/worker.js'
import { ensureWorkerAlive, writeWorkerCooldown } from '../src/worker_lifecycle.js'
import { removeTree } from './helpers/remove_tree.js'

// HAND-DERIVED: file names and the 5-minute throttle come from src/worker_lifecycle.ts; the rows assert order of events, not the wire form.
let dir = ''
const saved: Record<string, string | undefined> = {}

function markerPath(): string {
  return path.join(dir, 'worker-healthcheck.marker')
}

function plantMarker(): void {
  fs.writeFileSync(markerPath(), '')
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cooldown-marker-'))
  for (const name of ['TOKEN_GOAT_NO_WORKER_SPAWN', 'TG_SESSION_START_DEFER_WORKER']) saved[name] = process.env[name]
  // Spawning stays off in effect: deferred start only asks the host to wake a worker, it never starts one here.
  process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'
  process.env['TG_SESSION_START_DEFER_WORKER'] = '1'
})

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  removeTree(dir)
})

describe('a worker cooldown drops the health-check marker', () => {
  it('writeWorkerCooldown removes a fresh marker', () => {
    plantMarker()
    writeWorkerCooldown(dir, 'test-backoff', 30_000)
    expect(fs.existsSync(markerPath())).toBe(false)
  })

  it('writeWorkerCooldown with no marker present still writes the cooldown', () => {
    writeWorkerCooldown(dir, 'test-backoff', 30_000)
    expect(fs.existsSync(path.join(dir, 'worker-cooldown.json'))).toBe(true)
  })

  it('auto-heal stays quiet during the pause and checks again once it has run out', () => {
    plantMarker()
    writeWorkerCooldown(dir, 'test-backoff', 30_000)
    ensureWorkerAlive(dir)
    expect(fs.existsSync(markerPath()), 'inside the pause nothing past the cooldown check runs').toBe(false)

    // A pause that ended a minute ago: the marker is gone, so the first call after it judges the pid file at once.
    writeWorkerCooldown(dir, 'test-backoff', 1, Date.now() - 60_000)
    ensureWorkerAlive(dir)
    expect(fs.existsSync(markerPath()), 'after the pause the liveness check ran and stamped its marker').toBe(true)
  })

  it('the memory handover pause drops the marker', () => {
    for (const at of [0, 30_000, 60_000]) maybeSpawnRssSuccessor(dir, at, () => undefined)
    plantMarker()
    expect(maybeSpawnRssSuccessor(dir, 90_000, () => undefined)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'worker-cooldown.json'))).toBe(true)
    expect(fs.existsSync(markerPath())).toBe(false)
  })

  it('the failed successor pause drops the marker', () => {
    plantMarker()
    expect(() => maybeSpawnRssSuccessor(dir, 0, () => { throw new Error('spawn refused') })).toThrow('spawn refused')
    expect(fs.existsSync(path.join(dir, 'worker-cooldown.json'))).toBe(true)
    expect(fs.existsSync(markerPath())).toBe(false)
  })
})
