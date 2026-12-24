// The /dev/shm data folder is used only when it is absent or ours. Fixture provenance: HAND-DERIVED (modes and owners are set per row; the real-filesystem rows make their own temp directories and remove them).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { devShmDirUsable } from '../src/constants.js'

const OWNER = 1000
const DIR = '/dev/shm/token-goat-ephemeral-1000'

const absent = (): never => {
  throw Object.assign(new Error('absent'), { code: 'ENOENT' })
}
const denied = (): never => {
  throw Object.assign(new Error('denied'), { code: 'EACCES' })
}
const stat = (over: { isDirectory?: boolean; isSymbolicLink?: boolean; mode?: number; uid?: number }) => ({
  isDirectory: () => over.isDirectory ?? true,
  isSymbolicLink: () => over.isSymbolicLink ?? false,
  mode: over.mode ?? 0o40700,
  uid: over.uid ?? OWNER,
})

describe('devShmDirUsable decides from lstat alone', () => {
  it('accepts a folder that does not exist yet, since it is created 0700', () => {
    expect(devShmDirUsable(DIR, absent, OWNER)).toBe(true)
  })

  it('accepts a private folder this user owns', () => {
    expect(devShmDirUsable(DIR, () => stat({ mode: 0o40700 }), OWNER)).toBe(true)
  })

  it('accepts a folder others can read but not write', () => {
    expect(devShmDirUsable(DIR, () => stat({ mode: 0o40755 }), OWNER)).toBe(true)
  })

  it.each([0o40775, 0o40757, 0o40777])('refuses a folder with a group or other write bit (mode %i)', (mode) => {
    expect(devShmDirUsable(DIR, () => stat({ mode }), OWNER)).toBe(false)
  })

  it('refuses a symbolic link, even one a private folder sits behind', () => {
    expect(devShmDirUsable(DIR, () => stat({ isDirectory: false, isSymbolicLink: true, mode: 0o120777 }), OWNER)).toBe(false)
  })

  it('refuses a regular file in the folder\'s place', () => {
    expect(devShmDirUsable(DIR, () => stat({ isDirectory: false, mode: 0o100600 }), OWNER)).toBe(false)
  })

  it('refuses a folder owned by another user', () => {
    expect(devShmDirUsable(DIR, () => stat({ uid: 0 }), OWNER)).toBe(false)
  })

  it('refuses a folder it cannot inspect, rather than assuming it is absent', () => {
    expect(devShmDirUsable(DIR, denied, OWNER)).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('devShmDirUsable on the real filesystem', () => {
  let root = ''
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shm-trust-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('accepts a private folder this user made', () => {
    const dir = path.join(root, 'private')
    fs.mkdirSync(dir, { mode: 0o700 })
    expect(devShmDirUsable(dir, fs.lstatSync, process.getuid?.())).toBe(true)
  })

  it('refuses a folder made writable by others', () => {
    const dir = path.join(root, 'open')
    fs.mkdirSync(dir)
    fs.chmodSync(dir, 0o777)
    expect(devShmDirUsable(dir, fs.lstatSync, process.getuid?.())).toBe(false)
  })

  it('refuses a symbolic link to a private folder', () => {
    const target = path.join(root, 'target')
    fs.mkdirSync(target, { mode: 0o700 })
    const link = path.join(root, 'link')
    fs.symlinkSync(target, link)
    expect(devShmDirUsable(link, fs.lstatSync, process.getuid?.())).toBe(false)
  })
})
