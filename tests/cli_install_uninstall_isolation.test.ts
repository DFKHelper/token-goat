import type * as CodexInstall from '../src/bridges/codex_install.js'
import type * as HermesInstall from '../src/bridges/hermes_install.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import { cmdUninstall } from '../src/cli_install.js'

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
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    await expect(cmdUninstall({ hermes: true })).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
    expect(written.join('')).toContain('Could not remove the token-goat Hermes Agent integration: hermes config refused')
  })
})
