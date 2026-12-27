// Provenance: HAND-DERIVED (line counts and file names chosen from the P26 report case, independent of the code under test).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { preBashHandler } from '../src/hooks_bash.js'
import { recordFileRead } from '../src/session.js'
import { clearModuleCaches } from '../src/reset.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { indexableDir } from './helpers/temp-config.js'

const bash = (command: string) => makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'short-file-session', raw: {} })

function make(name: string, lines: number): string {
  const dir = indexableDir().replace(/\\/g, '/')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name).replace(/\\/g, '/')
  writeFileSync(file, Array.from({ length: lines }, (_, i) => (i % 10 === 0 ? `## Part ${i / 10 + 1}` : `Line ${i} of the fixture.`)).join('\n') + '\n')
  return file
}

describe('a whole read by shell of a short file', () => {
  beforeEach(() => clearModuleCaches())

  it('lets cat and a 1-to-end sed range through for an 87-line file', () => {
    const doc = make('short_a.md', 87)
    expect(preBashHandler(bash(`cat ${doc}`)).hookType).toBe('pass')
    expect(preBashHandler(bash(`sed -n '1,87p' ${doc}`)).hookType).not.toBe('deny')
  })

  it('lets the same short read through for Copilot CLI, and still refuses a long file', () => {
    const copilot = (command: string) => makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'short-file-copilot', raw: { _tg_harness: 'copilot_cli' } })
    expect(preBashHandler(copilot(`cat ${make('short_c.md', 87)}`)).hookType).toBe('pass')
    expect(preBashHandler(copilot(`cat ${make('long_c.md', 250)}`)).hookType).toBe('deny')
  })

  it('still refuses a file of 200 lines or more', () => {
    const doc = make('long_a.md', 200)
    expect(preBashHandler(bash(`cat ${doc}`)).hookType).toBe('deny')
    expect(preBashHandler(bash(`sed -n '1,200p' ${doc}`)).hookType).toBe('deny')
  })

  it('still refuses a short secret file', () => {
    const dir = indexableDir().replace(/\\/g, '/')
    mkdirSync(dir, { recursive: true })
    const env = join(dir, '.env').replace(/\\/g, '/')
    writeFileSync(env, 'KEY=1\n')
    expect(preBashHandler(bash(`cat ${env}`)).hookType).toBe('deny')
  })

  it('still refuses a repeat of a short file already held whole', () => {
    const doc = make('short_b.md', 60)
    recordFileRead(doc)
    expect(preBashHandler(bash(`cat ${doc}`)).hookType).toBe('deny')
  })
})
