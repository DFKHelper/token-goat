import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-unreadable-test.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-unreadable-project-test.toml')

const { invalidateConfigCache } = await import('../src/config.js')
const { cmdConfig } = await import('../src/config_commands.js')

function clearFiles(): void {
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`]) fs.rmSync(p, { recursive: true, force: true })
}

describe('config set when config.toml can neither be read nor backed up', () => {
  beforeEach(() => { invalidateConfigCache(); clearFiles() })
  afterEach(() => { invalidateConfigCache(); clearFiles() })

  it('refuses, names the file and the reason, and leaves it alone', () => {
    // HAND-DERIVED: a directory at the config path fails the read (EISDIR) and the copy-aside alike.
    fs.mkdirSync(_testConfigPath)
    fs.writeFileSync(path.join(_testConfigPath, 'keep.txt'), 'x')
    let message = ''
    try { cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' }) } catch (e) { message = (e as Error).message }
    expect(message).toContain('could not be copied aside')
    expect(message).toContain('config.toml')
    expect(message).toContain('Nothing was changed')
    expect(fs.statSync(_testConfigPath).isDirectory()).toBe(true)
    expect(fs.readFileSync(path.join(_testConfigPath, 'keep.txt'), 'utf8')).toBe('x')
  })

  it('a missing file stays a normal first write', () => {
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toContain('max_lines')
  })
})
