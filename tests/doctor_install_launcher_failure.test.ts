import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkInstall } from '../src/cli_doctor.js'

// Provenance: HAND-DERIVED. The launcher is a stand-in script written here that only exits with a chosen code; nothing else is run.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-install-launcher-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

function withLauncher<T>(body: string, run: () => T): T {
  const win = process.platform === 'win32'
  const file = path.join(tmp, win ? 'token-goat.cmd' : 'token-goat')
  fs.writeFileSync(file, win ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const before = process.env.PATH
  process.env.PATH = tmp
  try {
    return run()
  } finally {
    process.env.PATH = before
    fs.rmSync(file, { force: true })
  }
}

describe('doctor install check when the launcher exists but fails', () => {
  it('reports the exit code, not "not found"', () => {
    const r = withLauncher('exit 7', () => checkInstall())
    expect(r.status).toBe('fail')
    expect(r.message).not.toContain('not found')
    expect(r.message).toContain('exit code 7')
  })
})
