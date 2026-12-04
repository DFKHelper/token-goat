import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { serverStatusSweep, type Outcome } from '../src/hook_client.js'
import type * as HookIpc from '../src/hook_ipc.js'
import { serverKeyPath, type ServerStatus } from '../src/hook_ipc.js'

// Reads queued by a test return first; with the queue empty the real key file is read.
const keyReads = vi.hoisted(() => ({ next: [] as Array<Buffer | undefined> }))
vi.mock('../src/hook_ipc.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookIpc>()
  return { ...actual, readServerKey: (dir?: string) => (keyReads.next.length > 0 ? keyReads.next.shift() : actual.readServerKey(dir)) }
})

// Provenance: HAND-DERIVED from the attempt() outcome kinds in src/hook_client.ts; the seam stands in for the socket attempt only.
const KEY_BYTES = 32
const STATUS: ServerStatus = { pid: 4_200_051, slot: 0, version: '0.0.0', startedAt: 1, lastUsedAt: 1, served: 0, errors: 0 }
// Slot 0 gives `outcome`; every other slot is absent, so the sweep sees one answer and no further server.
const slotZero =
  (outcome: Outcome) =>
  async (slot: number): Promise<Outcome> =>
    slot === 0 ? outcome : { kind: 'absent' }
const neverAsked = async (): Promise<Outcome> => {
  throw new Error('a slot was asked although the server key is missing or unreadable')
}

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-slot-sweep-'))
})

afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('serverStatusSweep without a usable server key', () => {
  it('settles with no statuses when no key file exists, and asks no slot', async () => {
    expect(await serverStatusSweep(dir, neverAsked)).toEqual({ statuses: [], conclusive: true })
  })

  it('stays unsettled when the key file exists but cannot be read as a key, and asks no slot', async () => {
    fs.writeFileSync(serverKeyPath(dir), Buffer.alloc(5), { mode: 0o600 })
    expect(await serverStatusSweep(dir, neverAsked)).toEqual({ statuses: [], conclusive: false })
  })
})

describe('serverStatusSweep maps each slot outcome', () => {
  beforeEach(() => {
    fs.writeFileSync(serverKeyPath(dir), randomBytes(KEY_BYTES), { mode: 0o600 })
  })

  it.each<[string, Outcome, boolean, ServerStatus[]]>([
    ['served', { kind: 'served', reply: { ok: true, info: STATUS } }, true, [STATUS]],
    ['absent', { kind: 'absent' }, true, []],
    ['refused', { kind: 'refused' }, false, []],
    ['lost', { kind: 'lost' }, false, []],
    ['an error reply', { kind: 'served', reply: { ok: false, error: 'boom' } }, false, []],
    ['a reply with no status', { kind: 'served', reply: { ok: true, stdout: '' } }, false, []],
  ])('a slot that answered %s', async (_name, outcome, conclusive, statuses) => {
    expect(await serverStatusSweep(dir, slotZero(outcome))).toEqual({ statuses, conclusive })
  })

  it('stays unsettled when a slot is still busy at the deadline, without waiting on the wall clock', async () => {
    // The fake clock moves 60 s per attempt, past the control deadline, so the busy retry loop ends after one attempt per slot.
    vi.useFakeTimers({ toFake: ['Date'] })
    const busy = async (): Promise<Outcome> => {
      vi.setSystemTime(Date.now() + 60_000)
      return { kind: 'busy' }
    }
    expect(await serverStatusSweep(dir, busy)).toEqual({ statuses: [], conclusive: false })
  })
})

describe('serverStatusSweep reads the server key once', () => {
  beforeEach(() => {
    fs.writeFileSync(serverKeyPath(dir), randomBytes(KEY_BYTES), { mode: 0o600 })
  })

  afterEach(() => {
    keyReads.next.length = 0
  })

  it('asks the slot with the key it read at the start, so a second unreadable read cannot empty the answer', async () => {
    // HAND-DERIVED: the queued reads are a key, then unreadable; a sweep that reads the key again asks no slot and reports no statuses.
    keyReads.next.push(randomBytes(KEY_BYTES), undefined)
    expect(await serverStatusSweep(dir, slotZero({ kind: 'served', reply: { ok: true, info: STATUS } }))).toEqual({ statuses: [STATUS], conclusive: true })
  })
})
