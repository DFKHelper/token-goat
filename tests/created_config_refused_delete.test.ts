import * as fs from 'node:fs'
import type * as NodeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

import { hasCreatedConfig } from '../src/bridges/created_configs.js'
import { copilotMcpConfigPath, installCopilotMcpServer, uninstallCopilotMcpServer } from '../src/bridges/copilot_mcp_install.js'
import { cursorMcpPath, installCursor, uninstallCursor } from '../src/bridges/cursor_install.js'
import { installVscode, uninstallVscode, vscodeMcpPath } from '../src/bridges/vscode_install.js'
import { installVisualStudio, uninstallVisualStudio, visualStudioUserMcpPath } from '../src/bridges/visualstudio_install.js'
import { takeFailedRemovals } from '../src/util.js'

const ENV_KEYS = ['TOKEN_GOAT_HOME', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'USERPROFILE', 'APPDATA', 'HOME', 'COPILOT_HOME'] as const
const failUnlink = vi.hoisted(() => ({ path: '' }))
const originalCwd = process.cwd()
let saved: Record<string, string | undefined>
let root: string
let home: string

useStubbedHookSelftest()

// Fails only the unlink of the one path a row names; other cleanup unlinks are untouched.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>()
  const unlinkSync = ((...args: Parameters<typeof real.unlinkSync>) => {
    if (failUnlink.path !== '' && args[0] === failUnlink.path) {
      throw Object.assign(new Error('injected unlink failure'), { code: 'EPERM' })
    }
    return real.unlinkSync(...args)
  }) as typeof real.unlinkSync
  return { ...real, unlinkSync }
})

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-created-refused-')))
  home = path.join(root, 'home')
  fs.mkdirSync(home)
  fs.mkdirSync(path.join(root, 'project'))
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'tg')
  process.env['LOCALAPPDATA'] = path.join(root, 'localappdata')
  process.env['XDG_DATA_HOME'] = path.join(root, 'localappdata')
  process.env['APPDATA'] = path.join(root, 'appdata')
  process.env['COPILOT_HOME'] = path.join(root, 'copilot-home')
  process.env['USERPROFILE'] = home
  process.env['HOME'] = home
  process.chdir(path.join(root, 'project'))
})

afterEach(() => {
  failUnlink.path = ''
  takeFailedRemovals()
  process.chdir(originalCwd)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

/** Uninstalls once with the delete refused, then again with it allowed: the record survives the refusal and the retry removes the file. */
function refusedDeleteThenRetry(file: string, uninstall: () => unknown): void {
  failUnlink.path = file
  uninstall()
  expect(fs.existsSync(file), 'the refused delete leaves the file in place').toBe(true)
  expect(hasCreatedConfig(file), 'the record stays while the file is still there').toBe(true)
  failUnlink.path = ''
  uninstall()
  expect(fs.existsSync(file), 'a retry removes the file it still has a record for').toBe(false)
}

describe('an installer keeps its created record until a refused delete is retried', () => {
  it('visualstudio', () => {
    installVisualStudio()
    refusedDeleteThenRetry(visualStudioUserMcpPath(), () => uninstallVisualStudio())
  })

  it('cursor', () => {
    installCursor()
    refusedDeleteThenRetry(cursorMcpPath(), () => uninstallCursor())
  })

  it('copilot mcp', () => {
    installCopilotMcpServer()
    refusedDeleteThenRetry(copilotMcpConfigPath(), () => uninstallCopilotMcpServer())
  })

  it('vscode', () => {
    installVscode()
    refusedDeleteThenRetry(vscodeMcpPath(), () => uninstallVscode())
  })
})
