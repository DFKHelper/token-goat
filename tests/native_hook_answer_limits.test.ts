import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { responseTimeoutFor } from '../src/hook_client.js'
import type { ServerRequest } from '../src/hook_ipc.js'

const ROOT = path.join(import.meta.dirname, '..')
const MIB = 1024 * 1024

// FORMAT-DERIVED: the two limits are read off the sources that define them, the native client's capture.rs and the Node shim's shim_common.ts.
function captureLimitBytes(): number {
  const text = fs.readFileSync(path.join(ROOT, 'native', 'tg-hook', 'src', 'capture.rs'), 'utf8')
  const match = /^const MAX_CAPTURE: usize = (\d+) << 20;$/m.exec(text)
  if (match === null) throw new Error('capture.rs no longer declares MAX_CAPTURE as `<n> << 20`')
  return Number(match[1]) * MIB
}

function shimLimitBytes(): number {
  const text = fs.readFileSync(path.join(ROOT, 'src', 'bridges', 'shim_common.ts'), 'utf8')
  const match = /const SHIM_MAX_BUFFER_BYTES = (\d+) \* 1024 \* 1024/.exec(text)
  if (match === null) throw new Error('shim_common.ts no longer declares SHIM_MAX_BUFFER_BYTES as `<n> * 1024 * 1024`')
  return Number(match[1]) * MIB
}

describe('the native client accepts the answer size the Node shim accepts', () => {
  it('holds as much of a route answer as the shim lets through', () => {
    expect(captureLimitBytes()).toBe(shimLimitBytes())
    expect(shimLimitBytes()).toBeGreaterThan(8 * MIB)
  })
})

interface Row {
  harness: string
  env: string | null
  ms: number
  why: string
}

const VARIABLE = 'TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS'
const saved = process.env[VARIABLE]

afterEach(() => {
  if (saved === undefined) delete process.env[VARIABLE]
  else process.env[VARIABLE] = saved
})

// HAND-DERIVED: native/tg-hook/response_timeouts.json is the one table; tg-hook's own test (main.rs) runs the same rows through its parser.
const TABLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'native', 'tg-hook', 'response_timeouts.json'), 'utf8')) as Row[]

describe('the hook response timeout, one table for both clients', () => {
  it('has the rows the native test counts', () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(15)
  })

  for (const [n, row] of TABLE.entries()) {
    it(`row ${n}: ${row.harness} ${JSON.stringify(row.env).slice(0, 30)} -> ${row.ms} (${row.why})`, () => {
      if (row.env === null) delete process.env[VARIABLE]
      else process.env[VARIABLE] = row.env
      const request: ServerRequest = { kind: 'hook', event: 'pre_tool_use', input: '{}', elapsedMs: 0, env: { TOKEN_GOAT_HARNESS_OVERRIDE: row.harness }, cwd: process.cwd() }
      expect(responseTimeoutFor(request)).toBe(row.ms)
    })
  }
})
