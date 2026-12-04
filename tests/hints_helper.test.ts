import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { showHintOnce } from '../src/hints.js'
import { clearModuleCaches } from '../src/reset.js'
import { exportSessionState, importSessionState, markHintShown, wasHintShown } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'

// Provenance: HAND-DERIVED. The expected booleans follow from the rule in the task brief (show when the key is new or its stored trigger differs), computed here independently of showHintOnce's implementation.

let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hint-once-'))
  process.env['TOKEN_GOAT_HOME'] = tmpHome
  clearModuleCaches()
})

afterEach(() => {
  clearModuleCaches()
  if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
  else process.env['TOKEN_GOAT_HOME'] = prevHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

const show = (trigger: string, key = 'src/a.ts', category: 'edit_callers_tests' | 'duplicate_function' = 'edit_callers_tests'): boolean =>
  showHintOnce({ category, key, trigger })

describe('showHintOnce', () => {
  it('shows a key once for the same trigger', () => {
    expect(show('h1')).toBe(true)
    expect(show('h1')).toBe(false)
  })

  it('shows the same key again when its trigger changes', () => {
    expect(show('h1')).toBe(true)
    expect(show('h2')).toBe(true)
    expect(show('h2')).toBe(false)
  })

  it('re-shows when the trigger returns to an earlier value', () => {
    expect(show('A')).toBe(true)
    expect(show('B')).toBe(true)
    expect(show('A')).toBe(true)
  })

  it('stays quiet when the trigger repeats after returning', () => {
    expect(show('A')).toBe(true)
    expect(show('B')).toBe(true)
    expect(show('A')).toBe(true)
    expect(show('A')).toBe(false)
  })

  it('leaves other keys and other categories unaffected', () => {
    expect(show('h1')).toBe(true)
    expect(show('h1', 'src/b.ts')).toBe(true)
    expect(show('h1', 'src/a.ts', 'duplicate_function')).toBe(true)
    expect(show('h2', 'src/b.ts')).toBe(true)
    expect(show('h1')).toBe(false)
  })

  it('persists a bounded string array and round-trips the decision', () => {
    const longTrigger = 'x'.repeat(5000)
    expect(show(longTrigger)).toBe(true)
    const snapshot = exportSessionState()
    expect(snapshot.hintsShown.length).toBe(1)
    expect(snapshot.hintsShown.every((k) => typeof k === 'string' && k.length < 200)).toBe(true)
    clearModuleCaches()
    importSessionState(snapshot)
    expect(show(longTrigger)).toBe(false)
    expect(show('h2')).toBe(true)
  })
})

describe('showHintOnce across hook processes merging the session file', () => {
  const sid = 'hint-once-merge-session'
  const freshProcess = (): void => {
    clearModuleCaches()
    loadSessionState(sid)
  }

  it('does not bring a superseded trigger back from an older process', () => {
    freshProcess()
    expect(show('A')).toBe(true)
    saveSessionState(sid)

    freshProcess()
    const staleView = exportSessionState()

    freshProcess()
    expect(show('B')).toBe(true)
    saveSessionState(sid)

    clearModuleCaches()
    importSessionState(staleView)
    markHintShown('plain-entry')
    saveSessionState(sid)

    freshProcess()
    expect(wasHintShown('plain-entry')).toBe(true)
    expect(show('B')).toBe(false)
    expect(show('A')).toBe(true)
  })

  it('lets a process that changed the trigger beat the disk view', () => {
    freshProcess()
    expect(show('A')).toBe(true)
    saveSessionState(sid)

    freshProcess()
    const staleView = exportSessionState()

    freshProcess()
    expect(show('B')).toBe(true)
    saveSessionState(sid)

    clearModuleCaches()
    importSessionState(staleView)
    expect(show('C')).toBe(true)
    saveSessionState(sid)

    freshProcess()
    expect(show('C')).toBe(false)
    expect(show('B')).toBe(true)
  })
})
