import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { _resetDataDirCacheForTesting, dataDir } from '../src/constants.js'

let previousCwd: string | null = null

describe('TOKEN_GOAT_DATA_DIR', () => {
  afterEach(() => {
    if (previousCwd !== null) {
      process.chdir(previousCwd)
      previousCwd = null
    }
    vi.unstubAllEnvs()
    _resetDataDirCacheForTesting()
  })

  it('uses the ordinary data directory when the working directory was deleted', () => {
    // HAND-DERIVED: a deleted working directory makes process.cwd() throw ENOENT on Linux; the Linux branch is forced by spoofing the platform, restored in finally.
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const cwdSpy = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' })
    })
    try {
      vi.stubEnv('TOKEN_GOAT_DATA_DIR', '')
      vi.stubEnv('XDG_DATA_HOME', path.join(os.tmpdir(), 'xdg-deleted-cwd'))
      _resetDataDirCacheForTesting()
      expect(() => dataDir()).not.toThrow()
      expect(dataDir()).toBe(path.join(os.tmpdir(), 'xdg-deleted-cwd', 'token-goat'))
    } finally {
      cwdSpy.mockRestore()
      if (realPlatform !== undefined) Object.defineProperty(process, 'platform', realPlatform)
    }
  })

  it('uses the trimmed explicit path before platform-specific defaults', () => {
    const explicit = path.join(os.tmpdir(), 'token-goat explicit data')
    vi.stubEnv('TOKEN_GOAT_DATA_DIR', `  ${explicit}  `)
    vi.stubEnv('LOCALAPPDATA', path.join(os.tmpdir(), 'legacy-local'))
    vi.stubEnv('XDG_DATA_HOME', path.join(os.tmpdir(), 'legacy-xdg'))
    _resetDataDirCacheForTesting()

    expect(dataDir()).toBe(path.resolve(explicit))
  })

  it('falls back to the platform-specific default when the override is blank', () => {
    const platformDefault = path.join(os.tmpdir(), 'legacy-data')
    vi.stubEnv('TOKEN_GOAT_DATA_DIR', '  ')
    vi.stubEnv('LOCALAPPDATA', platformDefault)
    vi.stubEnv('XDG_DATA_HOME', platformDefault)
    _resetDataDirCacheForTesting()

    expect(dataDir()).toBe(
      process.platform === 'win32'
        ? path.join(platformDefault, 'dfk-helper', 'token-goat')
        : path.join(platformDefault, 'token-goat'),
    )
  })

  it.skipIf(process.platform !== 'linux')('uses ephemeral storage from a /dev/shm working directory', () => {
    previousCwd = process.cwd()
    process.chdir('/dev/shm')
    vi.stubEnv('TOKEN_GOAT_DATA_DIR', path.join(os.homedir(), '.cache', 'persistent-token-goat'))
    vi.stubEnv('XDG_DATA_HOME', path.join(os.homedir(), '.cache', 'persistent-xdg'))
    _resetDataDirCacheForTesting()

    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
    expect(dataDir()).toBe(`/dev/shm/token-goat-ephemeral-${uid}`)
  })

  it.skipIf(process.platform !== 'linux')('keeps an explicit /dev/shm data-dir override', () => {
    previousCwd = process.cwd()
    process.chdir('/dev/shm')
    const explicit = path.join('/dev/shm', 'token-goat-explicit')
    vi.stubEnv('TOKEN_GOAT_DATA_DIR', explicit)
    _resetDataDirCacheForTesting()

    expect(dataDir()).toBe(explicit)
  })
})
