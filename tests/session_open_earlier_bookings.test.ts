import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearModuleCaches } from '../src/reset.js'
import { bookFileRead, confirmFileReadDelivered, epochReadCounts, getSessionFileEntry, MAX_EARLIER_BOOKINGS, wasFileFullyReadThisSession } from '../src/session.js'

// HAND-DERIVED: each row counts reads by hand from the order of the events. Claude Code rows carry a tool_use_id on every event (the field toolUseIdOf reads); the Copilot CLI row carries none, as an id-less host sends nothing to match on.
const tmpFiles: string[] = []

function makeTmpFile(): string {
  const p = path.join(os.tmpdir(), `tg-open-${process.pid}-${Math.random().toString(36).slice(2)}.txt`)
  fs.writeFileSync(p, 'data')
  tmpFiles.push(p)
  return p
}

beforeEach(() => {
  clearModuleCaches()
})

afterEach(() => {
  for (const p of tmpFiles.splice(0)) fs.rmSync(p, { force: true })
})

describe('a booking still open is no read in the confirmed view', () => {
  it('Claude Code: whole read open, ranged read delivered, then the whole-file claim is false', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'toolu_whole')
    bookFileRead(p, false, 'toolu_range')
    confirmFileReadDelivered(p, 'toolu_range')
    expect(wasFileFullyReadThisSession(p)).toBe(false)
    expect(epochReadCounts(getSessionFileEntry(p)!).fullReads).toBe(0)
  })

  it('Claude Code: the whole read delivered late then backs the claim', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'toolu_whole')
    bookFileRead(p, false, 'toolu_range')
    confirmFileReadDelivered(p, 'toolu_range')
    confirmFileReadDelivered(p, 'toolu_whole')
    expect(wasFileFullyReadThisSession(p)).toBe(true)
  })

  it('Claude Code: a delivered whole read still backs the claim while a later booking is open', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'toolu_a')
    confirmFileReadDelivered(p, 'toolu_a')
    bookFileRead(p, true, 'toolu_b')
    bookFileRead(p, false, 'toolu_c')
    expect(wasFileFullyReadThisSession(p)).toBe(true)
    expect(epochReadCounts(getSessionFileEntry(p)!).fullReads).toBe(1)
  })

  it('Claude Code: an open whole read between a delivered one and a later open one is still not counted', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'toolu_a')
    bookFileRead(p, true, 'toolu_b')
    confirmFileReadDelivered(p, 'toolu_b')
    bookFileRead(p, true, 'toolu_c')
    bookFileRead(p, false, 'toolu_d')
    expect(epochReadCounts(getSessionFileEntry(p)!).fullReads).toBe(1)
    expect(wasFileFullyReadThisSession(p)).toBe(true)
  })

  it('Copilot CLI (no ids): a whole read never confirmed is taken back by the next booking', () => {
    const p = makeTmpFile()
    bookFileRead(p, true)
    bookFileRead(p, false)
    confirmFileReadDelivered(p)
    expect(wasFileFullyReadThisSession(p)).toBe(false)
    expect(getSessionFileEntry(p)?.readCount).toBe(1)
  })
})

describe('the bounded list gives back the counts of an open booking it drops', () => {
  it('Claude Code: more open ranged reads than the list holds leave only the held ones counted', () => {
    const p = makeTmpFile()
    const total = MAX_EARLIER_BOOKINGS + 4
    for (let k = 0; k < total; k++) bookFileRead(p, false, `toolu_${k}`)
    const entry = getSessionFileEntry(p)!
    // limit: the held open bookings are the list plus the current one; the rest were dropped and taken back
    expect(entry.readCount).toBe(MAX_EARLIER_BOOKINGS + 1)
    expect(epochReadCounts(entry).reads).toBe(0)
  })

  it('Claude Code: a dropped open whole read does not leave its stamp behind', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'toolu_first')
    for (let k = 0; k < MAX_EARLIER_BOOKINGS + 1; k++) bookFileRead(p, false, `toolu_r${k}`)
    expect(wasFileFullyReadThisSession(p)).toBe(false)
    expect(getSessionFileEntry(p)?.fullReadCount ?? 0).toBe(0)
  })
})
