import * as fs from 'node:fs'
import type * as NodeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'
import { takeFailedRemovals } from '../src/util.js'

const failUnlink = vi.hoisted(() => ({ path: '' }))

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

describe('Hermes uninstall keeps the shim record until the shim is gone', () => {
  let tmp: string
  let home: string
  let previousHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-undeletable-'))
    home = path.join(tmp, 'hermes')
    previousHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
  })

  afterEach(() => {
    failUnlink.path = ''
    takeFailedRemovals()
    if (previousHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = previousHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('a shim the first uninstall could not delete is still removed by a retry', () => {
    installHermes()
    const shimPath = path.join(home, 'hooks', SHIM_FILE)
    failUnlink.path = shimPath
    uninstallHermes()
    expect(fs.existsSync(shimPath)).toBe(true)
    expect(takeFailedRemovals()).toContain(shimPath)
    failUnlink.path = ''
    uninstallHermes()
    expect(fs.existsSync(shimPath)).toBe(false)
  })
})
