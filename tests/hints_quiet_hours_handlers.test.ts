/** hints.quiet_hours through the real Grep, Write and Edit handlers: one row inside the window (advice dropped, a pass) and one outside (advice given). Provenance: HAND-DERIVED. The window is written around the pinned instant by tests/helpers/quiet_hours.ts, never read off the matcher; the triggers are the ones tests/hooks_grep.test.ts, hooks_write.test.ts and hooks_edit.test.ts already pin. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { preGrepHandler } from '../src/hooks_grep.js'
import { preWriteRewriteHandler } from '../src/hooks_write.js'
import { postEditHandler } from '../src/hooks_edit.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { pinClockAndWindow, releaseClockAndWindow } from './helpers/quiet_hours.js'

const NOON = new Date(2026, 0, 15, 12, 0, 0)
let n = 0
const sid = (tag: string): string => `quiet-${tag}-${process.pid}-${(n += 1)}`

afterEach(releaseClockAndWindow)

describe.each([['inside', 'pass'], ['outside', 'context']] as const)('hints.quiet_hours %s the window', (where, expected) => {
  it(`Grep structural hint is a ${expected}`, () => {
    pinClockAndWindow(NOON, where)
    const event = makeHookEvent({ toolName: 'Grep', toolInput: { path: 'src/worker.py', pattern: 'def ' }, sessionId: sid('grep') })
    expect(preGrepHandler(event).hookType).toBe(expected)
  })

  it(`Write rewrite hint is a ${expected}`, async () => {
    pinClockAndWindow(NOON, where)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quiet-write-'))
    try {
      const target = path.join(dir, 'f.txt')
      const old = Array.from({ length: 100 }, (_, i) => `line ${i}`)
      fs.writeFileSync(target, old.join('\n') + '\n')
      const next = [...old]
      next[10] = 'CHANGED 10'
      next[50] = 'CHANGED 50'
      const event = makeHookEvent({ eventName: 'pre_tool_use', toolName: 'Write', toolInput: { file_path: target, content: next.join('\n') + '\n' }, sessionId: sid('write') })
      expect((await preWriteRewriteHandler(event)).hookType).toBe(expected)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it(`Edit markdown re-read note is a ${expected}`, () => {
    pinClockAndWindow(NOON, where)
    const event = makeHookEvent({ eventName: 'post_tool_use', toolName: 'Edit', toolInput: { file_path: `/project/${sid('edit')}/README.md` }, sessionId: sid('edit') })
    expect(postEditHandler(event).hookType).toBe(expected)
  })
})
