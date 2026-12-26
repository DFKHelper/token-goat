import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'

// The wait is injected short so a held lock is reached in milliseconds, not the hardened 15 s.
vi.mock('../src/util.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, LOCK_WAIT_MS_HARDENED: 50 }
})

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-lock-test.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-lock-project-test.toml')
const lockPath = path.join(path.dirname(_testConfigPath), '.config.lock')

const { invalidateConfigCache } = await import('../src/config.js')
const { cmdConfig } = await import('../src/config_commands.js')

function clearFiles(): void {
  for (const file of [_testConfigPath, lockPath]) {
    try { fs.unlinkSync(file) } catch { /* ok */ }
  }
}

describe('config writers when another process holds the config lock', () => {
  beforeEach(() => {
    invalidateConfigCache()
    clearFiles()
  })
  afterEach(() => {
    invalidateConfigCache()
    clearFiles()
  })

  it('refuses a live-held lock past the wait, writes nothing, and leaves the holder lock alone', () => {
    // A live holder: this test process's own pid, with a fresh mtime, so it is neither stale nor abandoned.
    fs.writeFileSync(lockPath, `${process.pid}:1`)
    expect(() => cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })).toThrow(
      /config set: another token-goat process is changing settings; nothing was changed/,
    )
    expect(fs.existsSync(_testConfigPath)).toBe(false)
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(`${process.pid}:1`)
  })

  it('takes over an abandoned lock whose holder is gone, and writes', () => {
    fs.writeFileSync(lockPath, '999999999:1')
    const old = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(lockPath, old, old)
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toMatch(/max_lines = 200/)
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  it('a no-op set with the lock free succeeds without rewriting', () => {
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    const before = fs.readFileSync(_testConfigPath, 'utf8')
    expect(() => cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })).not.toThrow()
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toBe(before)
  })
})
