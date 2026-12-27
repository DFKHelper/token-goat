import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearModuleCaches } from '../src/reset.js'
import { bookFileRead, confirmFileReadDelivered, exportSessionState, getSessionFileEntry, importSessionState, unrecordFailedRead } from '../src/session.js'

// HAND-DERIVED: each row counts the reads by hand from the order of the four hook events a host sends for two parallel Reads of one file.
const tmpFiles: string[] = []

function makeTmpFile(): string {
  const p = path.join(os.tmpdir(), `tg-par-${process.pid}-${Math.random().toString(36).slice(2)}.txt`)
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

const reads = (p: string): number | undefined => getSessionFileEntry(p)?.readCount
const fullReads = (p: string): number | undefined => getSessionFileEntry(p)?.fullReadCount

describe('two parallel reads of one file keep one booking each', () => {
  it('counts both reads when both are delivered (pre A, pre B, post A, post B)', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    confirmFileReadDelivered(p, 'A')
    confirmFileReadDelivered(p, 'B')
    expect(reads(p)).toBe(2)
    expect(fullReads(p)).toBe(2)
  })

  it('counts the delivered read when the later one fails', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    confirmFileReadDelivered(p, 'A')
    unrecordFailedRead(p, 'B')
    expect(reads(p)).toBe(1)
    expect(fullReads(p)).toBe(1)
  })

  it('counts the delivered read when the earlier one fails', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    unrecordFailedRead(p, 'A')
    confirmFileReadDelivered(p, 'B')
    expect(reads(p)).toBe(1)
    expect(fullReads(p)).toBe(1)
  })

  it('counts neither read when both fail', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    unrecordFailedRead(p, 'B')
    unrecordFailedRead(p, 'A')
    expect(reads(p)).toBe(0)
  })

  it('takes a failure back once, even when the failure event arrives twice', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    unrecordFailedRead(p, 'A')
    unrecordFailedRead(p, 'A')
    confirmFileReadDelivered(p, 'B')
    expect(reads(p)).toBe(1)
  })

  it('keeps the present behaviour without ids: a booking that never got its post event is taken back', () => {
    const p = makeTmpFile()
    bookFileRead(p, true)
    bookFileRead(p, true)
    confirmFileReadDelivered(p)
    expect(reads(p)).toBe(1)
  })

  it('settles an earlier booking in another process that loaded the saved state', () => {
    const p = makeTmpFile()
    bookFileRead(p, true, 'A')
    bookFileRead(p, true, 'B')
    const saved = JSON.parse(JSON.stringify(exportSessionState())) as ReturnType<typeof exportSessionState>
    clearModuleCaches()
    importSessionState(saved)
    unrecordFailedRead(p, 'A')
    confirmFileReadDelivered(p, 'B')
    expect(reads(p)).toBe(1)
  })

  it('bounds the bookings it keeps open', () => {
    const p = makeTmpFile()
    for (let i = 0; i < 40; i++) bookFileRead(p, true, `T${i}`)
    expect(getSessionFileEntry(p)?.earlierBookings?.length).toBe(8)
  })
})
