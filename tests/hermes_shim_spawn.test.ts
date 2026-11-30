import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HERMES_HOOK_SCRIPT } from '../src/bridges/hermes.js'

let base: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-shim-spawn-'))
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

/** A token-goat on PATH that records it ran: a POSIX script and a Windows .cmd, so either shell finds one. */
function fakeTokenGoatOnPath(): { env: NodeJS.ProcessEnv; marker: string } {
  const dir = path.join(base, 'bin')
  fs.mkdirSync(dir)
  const marker = path.join(base, 'fake-token-goat-ran')
  fs.writeFileSync(path.join(dir, 'token-goat'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'token-goat.cmd'), `@echo off\r\necho ran > "${marker}"\r\n`)
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` }
  return { env, marker }
}

describe('the Hermes shim spawns no shell', () => {
  it('with no baked entry it never runs a token-goat found on PATH through a shell', () => {
    const { env, marker } = fakeTokenGoatOnPath()
    const shim = path.join(base, 'shim.cjs')
    fs.writeFileSync(shim, HERMES_HOOK_SCRIPT)
    const res = spawnSync(process.execPath, [shim, 'pre_tool_call'], {
      input: '{"tool_name":"read_file","tool_input":{"path":"a.ts"}}',
      encoding: 'utf8',
      env,
      timeout: 20_000,
    })
    expect(fs.existsSync(marker)).toBe(false)
    expect(res.status).toBe(0)
    expect(res.stderr).toContain('token-goat install --hermes')
  })
})
