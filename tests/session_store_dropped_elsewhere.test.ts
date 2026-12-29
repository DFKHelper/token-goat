import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadSessionState, saveSessionState } from '../src/session_store.js'
import {
  importSessionState,
  markCompacted,
  recordBashStartCwd,
  recordFileServedOutput,
  recordOutstandingAgentSpawn,
  removeOutstandingAgentSpawn,
  takeBashStartCwd,
  type SerializedSession,
} from '../src/session.js'

// Provenance: HAND-DERIVED. Two hook processes load one session file and save in either order; the file bytes are swapped by hand so each process's load-to-save window is exact, with no timers. The table rows below are named by the field each one drives, which tests/guards/session_atload_fields_have_dropped_test.test.ts pins.
let tmpHome: string
let prevHome: string | undefined
let target: string

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dropelsewhere-'))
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

/** One process seeds and saves; a second loads the seed, runs `drop` and saves; a third loaded the same seed, changed nothing, and saves last over the second's bytes. Returns what the file ends up holding. */
function dropThenCarry(sid: string, seed: () => void, drop: () => void): SerializedSession {
  importSessionState(empty())
  seed()
  saveSessionState(sid)
  const seedBytes = fs.readFileSync(sessionFile(sid))

  importSessionState(empty())
  loadSessionState(sid)
  drop()
  saveSessionState(sid)
  const droppedBytes = fs.readFileSync(sessionFile(sid))

  fs.writeFileSync(sessionFile(sid), seedBytes)
  importSessionState(empty())
  loadSessionState(sid)
  fs.writeFileSync(sessionFile(sid), droppedBytes)
  saveSessionState(sid)
  return JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
}

describe('dropped elsewhere stays dropped', () => {
  it('bashStartCwds: a start directory the other process took is not put back by one that only carried it', () => {
    const disk = dropThenCarry('sid-cwd', () => recordBashStartCwd('toolu_a', 'C:/proj'), () => { expect(takeBashStartCwd('toolu_a')).toBe('C:/proj') })
    expect(disk.bashStartCwds ?? []).toEqual([])
  })

  it('outstandingAgentSpawns: a spawn the other process finished is not put back by one that only carried it', () => {
    const disk = dropThenCarry('sid-spawn', () => recordOutstandingAgentSpawn('review the diff'), () => removeOutstandingAgentSpawn('review the diff'))
    expect(disk.outstandingAgentSpawns ?? []).toEqual([])
  })

  it('fileServedOutputs: a served-output id the other process cleared at compaction is not put back by one that only carried it', () => {
    const disk = dropThenCarry('sid-served', () => recordFileServedOutput(target, 'out-1'), () => { markCompacted(Date.now() + 5000) })
    expect((disk.fileServedOutputs ?? []).flatMap(([, ids]) => ids)).toEqual([])
  })
})
