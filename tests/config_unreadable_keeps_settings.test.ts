import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { indexableDir, tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-locked-test.toml')

const cfgMod = await import('../src/config.js')
const { loadConfig, invalidateConfigCache } = cfgMod
const isConfigUnread = (): boolean => ((cfgMod as Record<string, unknown>)['isConfigUnread'] as (() => boolean) | undefined)?.() ?? false
const { clearModuleCaches } = await import('../src/reset.js')
const { drainOnce } = await import('../src/worker.js')
const { dirtyQueuePathFor } = await import('../src/dirty_queue.js')

// HAND-DERIVED: a directory at the config path fails every read with EISDIR, the same "exists but cannot be read" class as a scanner's EBUSY; the shipped default of this key is 1000.
const GOOD = '[bash_compress]\nmax_lines = 123\n'

function clearFiles(): void {
  fs.rmSync(_testConfigPath, { recursive: true, force: true })
}

describe('a config.toml that cannot be read is unknown, not empty', () => {
  beforeEach(() => { clearModuleCaches(); clearFiles() })
  afterEach(() => { clearModuleCaches(); clearFiles() })

  it('keeps the last good settings of this process and reports the file as unread', () => {
    fs.writeFileSync(_testConfigPath, GOOD)
    expect(loadConfig().bash_compress.max_lines).toBe(123)
    expect(isConfigUnread()).toBe(false)
    invalidateConfigCache()
    fs.rmSync(_testConfigPath)
    fs.mkdirSync(_testConfigPath)
    expect(loadConfig().bash_compress.max_lines).toBe(123)
    expect(isConfigUnread()).toBe(true)
    fs.rmSync(_testConfigPath, { recursive: true })
    fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 321\n')
    expect(loadConfig().bash_compress.max_lines).toBe(321)
    expect(isConfigUnread()).toBe(false)
  })

  it('serves the project file of the root asked for, not the root of the last good load', () => {
    const rootA = fs.mkdtempSync(path.join(path.dirname(_testConfigPath), 'tg-root-a-'))
    const rootB = fs.mkdtempSync(path.join(path.dirname(_testConfigPath), 'tg-root-b-'))
    try {
      // HAND-DERIVED: the project file is .token-goat.toml in the root; bash_compress.max_lines is not a locked key.
      fs.writeFileSync(path.join(rootA, '.token-goat.toml'), '[bash_compress]\nmax_lines = 111\n')
      fs.writeFileSync(path.join(rootB, '.token-goat.toml'), '[bash_compress]\nmax_lines = 222\n')
      fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 123\n[worker]\nembed_threads = 3\n')
      expect(loadConfig(rootA).bash_compress.max_lines).toBe(111)
      fs.rmSync(_testConfigPath)
      fs.mkdirSync(_testConfigPath)
      const second = loadConfig(rootB)
      expect(second.bash_compress.max_lines).toBe(222)
      expect(second.worker.embed_threads).toBe(3)
      expect(loadConfig(rootA).bash_compress.max_lines).toBe(111)
      expect(isConfigUnread()).toBe(true)
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true })
      fs.rmSync(rootB, { recursive: true, force: true })
    }
  })

  it('with no earlier settings returns the defaults and reports the file as unread', () => {
    fs.mkdirSync(_testConfigPath)
    expect(loadConfig().bash_compress.max_lines).toBe(1000)
    expect(isConfigUnread()).toBe(true)
  })

  it('a missing or malformed file keeps today\'s behaviour: defaults, not unread', () => {
    expect(loadConfig().bash_compress.max_lines).toBe(1000)
    expect(isConfigUnread()).toBe(false)
    invalidateConfigCache()
    fs.writeFileSync(_testConfigPath, '[bash_compress\nmax_lines = =')
    expect(loadConfig().bash_compress.max_lines).toBe(1000)
    expect(isConfigUnread()).toBe(false)
  })

  it('drainOnce leaves the queue as it is while the file is unread, and drains once it reads', () => {
    const dir = indexableDir()
    const queue = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    const target = path.join(dir, 'a.ts')
    fs.writeFileSync(target, 'export const a = 1\n')
    fs.writeFileSync(queue, `${target}\n`)
    fs.mkdirSync(_testConfigPath)
    const index = vi.fn()
    const remove = vi.fn()
    drainOnce(dir, index, remove)
    expect(index).not.toHaveBeenCalled()
    expect(fs.readFileSync(queue, 'utf8')).toBe(`${target}\n`)
    fs.rmSync(_testConfigPath, { recursive: true })
    invalidateConfigCache()
    drainOnce(dir, index, remove)
    expect(fs.existsSync(queue) ? fs.readFileSync(queue, 'utf8') : '').not.toContain(target)
  })
})
