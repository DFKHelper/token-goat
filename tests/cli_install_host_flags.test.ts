/** `install --auto --<host>` must count every host flag as an explicit harness, or it prints "No developer ecosystems detected" and installs nothing. PROVENANCE: HAND-DERIVED from the install command's registered options (src/cli_cmd_integrations.ts) and the 401-P57 report bug 9. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DetectEcosystems from '../src/bridges/detect_ecosystems.js'
import { registerIntegrationCommands } from '../src/cli_cmd_integrations.js'
import { cmdInstall, HOST_FLAG_KEYS } from '../src/cli_install.js'

// HAND-DERIVED: a workspace where nothing is detected, the case where the explicit flag is all the user gave.
vi.mock('../src/bridges/detect_ecosystems.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DetectEcosystems>()),
  detectEcosystems: () => ({ items: [], detectedFlags: [] }),
}))

const NOT_A_HOST = new Set(['project', 'user', 'detect', 'auto', 'all', 'local', 'dev', 'index', 'syncInstalled'])

function registeredInstallKeys(): string[] {
  const program = new Command()
  const noop = (): ((...args: unknown[]) => Promise<void>) => async () => undefined
  registerIntegrationCommands(program, noop as never, {
    cmdHook: noop(), cmdInstall: noop(), cmdUninstall: noop(), cmdMcpStatus: noop(), cmdWorkerStart: noop(), cmdWorkerStop: noop(),
    cmdWorkerStatus: noop(), cmdHookServerRun: noop(), cmdHookServerStatus: noop(), cmdHookServerStop: noop(),
  } as never)
  const install = program.commands.find((c) => c.name() === 'install')
  if (install === undefined) throw new Error('install command not registered')
  return install.options.map((o) => o.attributeName()).filter((k) => !NOT_A_HOST.has(k))
}

describe('the host flag list', () => {
  it('names every host flag the install command registers, and nothing else', () => {
    expect([...HOST_FLAG_KEYS].sort()).toEqual(registeredInstallKeys().sort())
  })
})

describe('install --auto with a lone host flag', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home = ''
  let proj = ''
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-flag-home-'))
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-auto-flag-proj-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
  })
  afterEach(() => {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(proj, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('does not stop at "No developer ecosystems detected" for --qwen', async () => {
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    vi.spyOn(process, 'cwd').mockReturnValue(proj)
    await cmdInstall({ auto: true, qwen: true, index: false })
    const text = written.join('')
    expect(text).not.toContain('No developer ecosystems detected')
    expect(fs.existsSync(path.join(home, '.qwen', 'settings.json'))).toBe(true)
  })
})
