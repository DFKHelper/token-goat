import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookClient from '../src/hook_client.js'
import { uninstallNeovim } from '../src/bridges/neovim_install.js'
import { cmdUninstall } from '../src/cli_install.js'
import { takeFailedRemovals } from '../src/util.js'

vi.mock('../src/hook_client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookClient>()
  return { ...actual, queryServers: () => Promise.resolve([]) }
})

// HAND-DERIVED: a directory where the Lua file belongs cannot be read as a file, on every platform; that failure is not "nothing to remove".
describe('Neovim uninstall when the Lua file cannot be read', () => {
  const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
  let home: string
  let cwd: string
  let luaPath: string
  let stderr: string[]
  let stdout: string[]

  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nvim-unreadable-')))
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    cwd = process.cwd()
    process.chdir(home)
    luaPath = process.platform === 'win32' ? path.join(home, 'AppData', 'Local', 'nvim', 'after', 'plugin', 'token-goat.lua') : path.join(home, '.config', 'nvim', 'after', 'plugin', 'token-goat.lua')
    fs.mkdirSync(luaPath, { recursive: true })
    stderr = []
    stdout = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    for (const key of Object.keys(saved) as Array<keyof typeof saved>) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    process.chdir(cwd)
    fs.rmSync(home, { recursive: true, force: true })
    process.exitCode = undefined
    takeFailedRemovals()
    vi.restoreAllMocks()
  })

  it('uninstallNeovim throws an error naming the file', () => {
    expect(() => uninstallNeovim({ project: false })).toThrow(/token-goat\.lua/)
  })

  it('the uninstall command reports the failure and exits 1, not "No ... to remove"', async () => {
    await cmdUninstall({ neovim: true })
    expect(stderr.join('')).toMatch(/Neovim/)
    expect(stdout.join('')).not.toMatch(/No token-goat Neovim Lua integration to remove/)
    expect(process.exitCode).toBe(1)
  })
})
