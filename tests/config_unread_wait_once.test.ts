import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { indexableDir, tempConfigPath } from './helpers/temp-config.js'

const probe = vi.hoisted(() => ({ target: '', reads: 0, busyLeft: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  const readFileSync = ((p: unknown, o?: unknown) => {
    if (probe.target !== '' && String(p).replace(/\\/g, '/') === probe.target) {
      probe.reads++
      if (probe.busyLeft > 0) {
        probe.busyLeft--
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
    }
    return (real.readFileSync as (p: unknown, o?: unknown) => unknown)(p, o)
  }) as typeof real.readFileSync
  return { ...real, readFileSync, default: { ...real, readFileSync } }
})

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-wait-once-test.toml')
probe.target = path.resolve(_testConfigPath).replace(/\\/g, '/')

const { loadConfig, invalidateConfigCache, isConfigUnread } = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { drainOnce } = await import('../src/worker.js')
const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')

// HAND-DERIVED: a directory at the config path fails every read with EISDIR, the "exists but cannot be read" class; the number of reads of that path per loadConfig call is what is counted, never time.
describe('a config.toml that stays unreadable is waited on once', () => {
  beforeEach(() => { clearModuleCaches(); probe.reads = 0; probe.busyLeft = 0; fs.rmSync(_testConfigPath, { recursive: true, force: true }) })
  afterEach(() => { clearModuleCaches(); fs.rmSync(_testConfigPath, { recursive: true, force: true }) })

  it('reads twice on the first failed call and once on each later one', () => {
    fs.mkdirSync(_testConfigPath)
    loadConfig()
    expect(probe.reads).toBe(2)
    loadConfig()
    loadConfig()
    expect(probe.reads).toBe(4)
    expect(isConfigUnread()).toBe(true)
  })

  it('a file locked for a moment is still read by the retry', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 123\n')
    probe.busyLeft = 1
    expect(loadConfig().bash_compress.max_lines).toBe(123)
    expect(isConfigUnread()).toBe(false)
    expect(probe.reads).toBe(2)
  })

  it('a readable file after the spell is picked up at once, and a new spell waits again', () => {
    fs.mkdirSync(_testConfigPath)
    loadConfig()
    loadConfig()
    fs.rmSync(_testConfigPath, { recursive: true })
    fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 321\n')
    probe.reads = 0
    expect(loadConfig().bash_compress.max_lines).toBe(321)
    expect(isConfigUnread()).toBe(false)
    expect(probe.reads).toBe(1)
    invalidateConfigCache()
    fs.rmSync(_testConfigPath)
    fs.mkdirSync(_testConfigPath)
    probe.reads = 0
    loadConfig()
    expect(probe.reads).toBe(2)
  })

  it('the worker log names an unread spell once, not once per cycle', () => {
    const dir = indexableDir()
    fs.mkdirSync(_testConfigPath)
    drainOnce(dir, vi.fn(), vi.fn())
    drainOnce(dir, vi.fn(), vi.fn())
    drainOnce(dir, vi.fn(), vi.fn())
    const lines = (): string[] => fs.readFileSync(workerErrorLogPath(dir), 'utf8').split('\n').filter((l) => l.includes('config.toml cannot be read'))
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).not.toContain('repeated')
    fs.rmSync(_testConfigPath, { recursive: true })
    drainOnce(dir, vi.fn(), vi.fn())
    fs.mkdirSync(_testConfigPath)
    invalidateConfigCache()
    drainOnce(dir, vi.fn(), vi.fn())
    expect(lines()[0]).toContain('repeated 2 times')
  })
})
