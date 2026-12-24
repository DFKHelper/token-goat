import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as CodexInstall from '../src/bridges/codex_install.js'
import type * as HermesInstall from '../src/bridges/hermes_install.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stubs stand in for the real removals so each test forces one failure: a non-Hermes removal that throws must still abort the uninstall as it did before, and a Hermes removal that throws must be reported by name while the uninstall completes.
vi.mock('../src/bridges/codex_install.js', async (importOriginal) => ({
  ...(await importOriginal<typeof CodexInstall>()),
  uninstallCodex: vi.fn(() => {
    throw new Error('codex config is unreadable')
  }),
}))
vi.mock('../src/bridges/hermes_install.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HermesInstall>()),
  uninstallHermes: vi.fn(() => {
    throw new Error('hermes config refused')
  }),
}))

import { installAider } from '../src/bridges/aider_install.js'
import { grokConfigPath } from '../src/purge.js'
import { cmdUninstall } from '../src/cli_install.js'

describe('cmdUninstall when a removal cannot delete its file', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-uninstall-fail-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
  })

  afterEach(() => {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(home, { recursive: true, force: true })
    process.exitCode = undefined
    vi.restoreAllMocks()
  })

  it('a Grok config that cannot be deleted is named, sets exit 1, and the Aider removal after it still runs', async () => {
    installAider()
    // HAND-DERIVED: a directory where the Grok config file belongs makes unlink fail with a non-ENOENT error on every platform.
    fs.mkdirSync(grokConfigPath(), { recursive: true })
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    const errWritten: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      errWritten.push(String(chunk))
      return true
    })
    await expect(cmdUninstall({ grok: true, aider: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(errWritten.join('')).toContain('Could not remove the token-goat Grok CLI integration:')
    expect(written.join('')).toContain('Removed token-goat Aider coding conventions.')
  })
})

describe('cmdUninstall when one integration removal throws', () => {
  afterEach(() => {
    process.exitCode = undefined
    vi.restoreAllMocks()
  })

  it('a non-Hermes removal that throws still aborts the uninstall with its error', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await expect(cmdUninstall({ codex: true })).rejects.toThrow('codex config is unreadable')
  })

  it('a Hermes removal that throws is reported by name, sets a non-zero exit, and does not abort', async () => {
    const errWritten: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      errWritten.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await expect(cmdUninstall({ hermes: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(errWritten.join('')).toContain('Could not remove the token-goat Hermes Agent integration: hermes config refused')
  })
})
