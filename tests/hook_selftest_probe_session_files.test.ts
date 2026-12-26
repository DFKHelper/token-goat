import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { removeProbeSessionFiles } from '../src/hook_selftest.js'
import { sessionSidecarPath } from '../src/session_store.js'

// HAND-DERIVED: the probe session id and the files a session-start probe leaves are named by session_store.ts's own sidecar path; the probe's suffixes are the three a session start writes (.json state, .session-start, .session-start-owed).
const PROBE_FILES = ['tg-selftest.json', 'tg-selftest.session-start', 'tg-selftest.session-start-owed']

function sessionsDir(): string {
  const sidecar = sessionSidecarPath('tg-selftest', '.json')
  if (sidecar === null) throw new Error('sessionSidecarPath returned no path for the probe id')
  return path.dirname(sidecar)
}

let stderr: string[]
let stderrSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  fs.mkdirSync(sessionsDir(), { recursive: true })
  stderr = []
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  stderrSpy.mockRestore()
  for (const name of [...PROBE_FILES, 'sess-keep.json']) fs.rmSync(path.join(sessionsDir(), name), { recursive: true, force: true })
})

describe('the self-test removes the session files its probe leaves', () => {
  it('removes every probe file and keeps a real session', () => {
    for (const name of [...PROBE_FILES, 'sess-keep.json']) fs.writeFileSync(path.join(sessionsDir(), name), '{}')
    removeProbeSessionFiles('tg-selftest')
    for (const name of PROBE_FILES) expect(fs.existsSync(path.join(sessionsDir(), name))).toBe(false)
    expect(fs.existsSync(path.join(sessionsDir(), 'sess-keep.json'))).toBe(true)
  })

  it('reports a probe file it cannot remove on stderr and does not throw', () => {
    const stuck = path.join(sessionsDir(), 'tg-selftest.session-start')
    fs.mkdirSync(stuck)
    fs.writeFileSync(path.join(stuck, 'inner'), '')
    expect(() => removeProbeSessionFiles('tg-selftest')).not.toThrow()
    expect(stderr.join('')).toContain(stuck)
    expect(stderr.join('')).toContain('carries on')
  })

  it('stays silent when the probe left nothing behind', () => {
    removeProbeSessionFiles('tg-selftest')
    expect(stderr.join('')).not.toContain('could not remove')
  })
})
