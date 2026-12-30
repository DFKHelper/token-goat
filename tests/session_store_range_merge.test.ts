import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { importSessionState, recordFileLineRange, resetFileLineRanges, type SerializedSession } from '../src/session.js'

// Provenance: HAND-DERIVED. Two hook processes loading one session file and saving in either order is the race; the file bytes are swapped by hand so each process's load-to-save window is exact, with no timers.
let tmpHome: string
let prevHome: string | undefined
let target: string

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rangemerge-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  target = path.join(tmpHome, 'f.ts')
  fs.writeFileSync(target, 'x'.repeat(2000))
})

afterEach(() => {
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function empty(): SerializedSession {
  return JSON.parse(JSON.stringify({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })) as SerializedSession
}

function sessionFile(sid: string): string {
  const found = fs.readdirSync(tmpHome, { recursive: true, encoding: 'utf8' }).find((p) => p.endsWith(sid + '.json'))
  if (found === undefined) throw new Error('no session file for ' + sid)
  return path.join(tmpHome, found)
}

type Mutation = () => void
const noop: Mutation = () => {}
const drop: Mutation = () => resetFileLineRanges(target)
const add = (start: number, end: number): Mutation => () => recordFileLineRange(target, start, end)

/** One process loads the seed and runs `last`; another loads the same seed, runs `other` and saves first; then `last` saves over it. Returns what the file ends up holding. */
function race(sid: string, other: Mutation, last: Mutation): { ranges: Array<[number, number]>; identityKept: boolean } {
  importSessionState(empty())
  recordFileLineRange(target, 1, 10)
  saveSessionState(sid)
  const seedBytes = fs.readFileSync(sessionFile(sid))

  importSessionState(empty())
  loadSessionState(sid)
  other()
  saveSessionState(sid)
  const otherBytes = fs.readFileSync(sessionFile(sid))

  fs.writeFileSync(sessionFile(sid), seedBytes)
  importSessionState(empty())
  loadSessionState(sid)
  last()
  fs.writeFileSync(sessionFile(sid), otherBytes)
  saveSessionState(sid)

  const disk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
  const entry = (disk.fileLineRanges ?? []).find(([p]) => p.endsWith('f.ts'))
  return { ranges: entry?.[1] ?? [], identityKept: (disk.fileLineRangeIdentities ?? []).some(([p]) => p.endsWith('f.ts')) }
}

describe('a saved range another process dropped stays dropped', () => {
  it('does not put back a range the other process reset, when this one only carried it', () => {
    const got = race('sid-drop', drop, noop)
    expect(got.ranges).toEqual([])
    expect(got.identityKept).toBe(false)
  })

  it('keeps a range this process added after the other process reset the file', () => {
    expect(race('sid-drop-add', drop, add(100, 110)).ranges).toEqual([[100, 110]])
  })

  it('keeps the range the dropping process re-added, and not the dropped one', () => {
    const got = race('sid-drop-readd', () => { drop(); add(40, 50)() }, noop)
    expect(got.ranges).toEqual([[40, 50]])
  })

  it('keeps the identity the other process stamped for the file, not the one this process carried', () => {
    const rewriteThenAdd: Mutation = () => {
      drop()
      fs.writeFileSync(target, 'y'.repeat(3000))
      add(40, 50)()
    }
    race('sid-identity', rewriteThenAdd, noop)
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-identity'), 'utf8')) as SerializedSession
    const identity = (disk.fileLineRangeIdentities ?? []).find(([p]) => p.endsWith('f.ts'))?.[1]
    expect(identity?.size).toBe(3000)
  })

  it('still restores a range this process itself reset and re-recorded', () => {
    expect(race('sid-own-reset', noop, () => { drop(); add(60, 70)() }).ranges).toEqual([[60, 70]])
  })
})

describe('a range either process added is kept', () => {
  it('keeps the other process range when this one adds nothing', () => {
    expect(race('sid-keep-other', add(20, 30), noop).ranges).toEqual([[1, 10], [20, 30]])
  })

  it('keeps both when each process added a different range, in either save order', () => {
    expect(race('sid-both-a', add(20, 30), add(40, 50)).ranges.sort((a, b) => a[0] - b[0])).toEqual([[1, 10], [20, 30], [40, 50]])
    expect(race('sid-both-b', add(40, 50), add(20, 30)).ranges.sort((a, b) => a[0] - b[0])).toEqual([[1, 10], [20, 30], [40, 50]])
  })
})
