// A session save whose redaction throws writes nothing, so the state it was about to write must stay queued for the next save and the loss must reach the error log. Provenance: HAND-DERIVED. The throw is injected through a pass-through mock of secret_redact; every other module is real, on a scratch TOKEN_GOAT_HOME.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const redaction = vi.hoisted(() => ({ fail: false }))

vi.mock('../src/secret_redact.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['redactSerializedJson'] as (json: string) => unknown
  return {
    ...original,
    redactSerializedJson: (json: string) => {
      if (redaction.fail) throw new Error('injected redaction failure')
      return real(json)
    },
  }
})

import { importSessionState, recordFileRead } from '../src/session.js'
import { saveSessionState } from '../src/session_store.js'
import { workerErrorLogPath } from '../src/worker_lifecycle.js'
import { dataDir } from '../src/constants.js'

const SESSION = 'redaction-failure-session'
const EMPTY = { files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }

let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sess-redact-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  fs.mkdirSync(dataDir(), { recursive: true })
})

afterEach(() => {
  redaction.fail = false
  importSessionState(EMPTY)
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function sessionFiles(): string[] {
  const dir = path.join(tmpHome, 'sessions')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : []
}

describe('a session save whose redaction fails', () => {
  it('logs one bounded line and keeps the state for the next save', () => {
    importSessionState(EMPTY)
    recordFileRead('/proj/kept-through-a-failed-save.ts')
    redaction.fail = true
    saveSessionState(SESSION)

    expect(sessionFiles(), 'calibration: the failed save wrote nothing').toEqual([])
    const log = fs.readFileSync(workerErrorLogPath(dataDir()), 'utf8')
    expect(log.trim().split('\n'), 'one line').toHaveLength(1)
    expect(log).toContain('session state')
    expect(log).toContain('injected redaction failure')
    expect(log.length, 'bounded').toBeLessThan(400)

    redaction.fail = false
    importSessionState(EMPTY)
    saveSessionState(SESSION)

    const file = path.join(tmpHome, 'sessions', sessionFiles()[0] ?? 'missing.json')
    expect(fs.readFileSync(file, 'utf8')).toContain('/proj/kept-through-a-failed-save.ts')
  })
})
