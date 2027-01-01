import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ensureInstallId } from '../src/resident_process.js'
import type * as ResidentProcess from '../src/resident_process.js'
import { daemonEntryScript, drainHeartbeatPathFor, ensureWorkerAlive, workerPidPath, workerStampPath } from '../src/worker_lifecycle.js'
import { workerCommandLine } from './helpers/worker_identity.js'
import { removeTree } from './helpers/remove_tree.js'

// Provenance: HAND-DERIVED. EBUSY stands for a busy or unreadable disk, a read failure that is not ENOENT; only a definite "not there" may replace a healthy worker whose stamp names another install's script. node:fs's statSync alone is made to fail, for the one path the stamp names; the identity query answers as a confirmed worker so a wrongful stop would reach process.kill.
const busy = vi.hoisted(() => ({ target: null as string | null, dir: '', hits: 0 }))
const STAND_IN_PID = 313131

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (busy.target !== null && String(p) === busy.target) busy.hits += 1
    if (busy.target !== null && String(p) === busy.target) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    return (actual.statSync as (...args: unknown[]) => unknown)(p, ...rest)
  }) as typeof actual.statSync
  return { ...actual, statSync, default: { ...actual, statSync } }
})

vi.mock('../src/resident_process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ResidentProcess>()
  return { ...actual, queryProcessCommandLine: () => ({ status: 'found' as const, commandLine: workerCommandLine(daemonEntryScript(), busy.dir) }) }
})

let dir = ''
let savedHome: string | undefined
let savedNoSpawn: string | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-busy-'))
  busy.dir = dir
  savedHome = process.env['TOKEN_GOAT_HOME']
  process.env['TOKEN_GOAT_HOME'] = path.join(dir, 'home')
  ensureInstallId(dir)
  savedNoSpawn = process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
  process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'
})

afterEach(() => {
  busy.target = null
  vi.restoreAllMocks()
  removeTree(dir)
  if (savedNoSpawn === undefined) delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
  else process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = savedNoSpawn
  if (savedHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = savedHome
})

describe('a live worker stamped with another install entry script', () => {
  it('is kept when that script cannot be read for a reason other than not existing', () => {
    fs.writeFileSync(workerPidPath(dir), `${STAND_IN_PID}\n`)
    const heartbeat = drainHeartbeatPathFor(dir)
    fs.mkdirSync(path.dirname(heartbeat), { recursive: true })
    fs.writeFileSync(heartbeat, `${STAND_IN_PID}\n`)
    const otherEntry = path.join(dir, 'busy-install.mjs')
    busy.target = otherEntry
    fs.writeFileSync(workerStampPath(dir), `${otherEntry}|123|456`)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)

    ensureWorkerAlive(dir)

    expect(busy.hits, 'the stamp check reached the other install script').toBeGreaterThan(0)
    expect(killSpy, 'a busy disk must not stop a healthy worker').not.toHaveBeenCalledWith(STAND_IN_PID)
    expect(fs.readFileSync(workerPidPath(dir), 'utf8').trim()).toBe(String(STAND_IN_PID))
  })
})
