import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sweepServers, type Outcome } from '../src/hook_client.js'
import { serverKeyPath, SERVER_SLOTS } from '../src/hook_ipc.js'

// Provenance: HAND-DERIVED from the attempt() outcome kinds in src/hook_client.ts: stale is a server that retired on being asked, refused a wrong key or a hang-up before dispatch, absent no listener, busy a handshake or reply that did not come.
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-servers-'))
  fs.writeFileSync(serverKeyPath(dir), randomBytes(32), { mode: 0o600 })
})

afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

// Slot 0 gives `outcome`; the other slots are empty.
const slotZero =
  (outcome: Outcome) =>
  async (slot: number): Promise<Outcome> =>
    slot === 0 ? outcome : { kind: 'absent' }

describe('sweepServers counts only a slot that may hold a silent listener', () => {
  it.each<[string, Outcome]>([
    ['an empty slot', { kind: 'absent' }],
    ['a server that retired on being asked', { kind: 'stale' }],
    ['a server that hung up or refused our key', { kind: 'refused' }],
  ])('%s is not a slot that did not answer, for status and for stop', async (_name, outcome) => {
    expect((await sweepServers('status', dir, slotZero(outcome))).unanswered).toBe(0)
    expect((await sweepServers('stop', dir, slotZero(outcome))).unanswered).toBe(0)
  })

  it.each<[string, Outcome]>([
    ['busy past the deadline', { kind: 'busy' }],
    ['lost mid-request', { kind: 'lost' }],
    ['an oversize frame', { kind: 'oversize' }],
  ])('%s still counts as a slot that did not answer', async (_name, outcome) => {
    // The fake clock jumps past the control deadline so a busy slot is not retried for ten seconds.
    vi.useFakeTimers()
    let now = 1_000_000
    vi.setSystemTime(now)
    const asked = async (slot: number): Promise<Outcome> => {
      now += 60_000
      vi.setSystemTime(now)
      return slot === 0 ? outcome : { kind: 'absent' }
    }
    expect((await sweepServers('stop', dir, asked)).unanswered).toBe(1)
  })

  it('a stop that reached every server reports none unanswered', async () => {
    const stopped: Outcome = { kind: 'served', reply: { ok: true, stdout: '' } }
    const result = await sweepServers('stop', dir, async () => stopped)
    expect(result.unanswered).toBe(0)
    expect(result.replies).toHaveLength(SERVER_SLOTS)
  })
})
