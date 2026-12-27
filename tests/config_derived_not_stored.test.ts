import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import { parse } from 'smol-toml'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-derived-test.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-derived-project-test.toml')

import { defaultConfig, invalidateConfigCache, loadConfig } from '../src/config.js'
import { cmdConfig } from '../src/config_commands.js'

// Provenance: HAND-DERIVED from the load rules in src/config.ts read independently of the save path: defiance_threshold_pct is 100 minus suppress_threshold_pct when the file has none, and cache_max_bytes_per_output and large_file_symbol_only_kb are cut down to cache_max_bytes and large_file_skip_kb at load.
function stored(): Record<string, Record<string, unknown>> {
  return parse(fs.readFileSync(_testConfigPath, 'utf8')) as Record<string, Record<string, unknown>>
}

describe('a save never stores a value nobody wrote', () => {
  beforeEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })
  afterEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })

  it('config set of the suppress threshold twice leaves the defiance ceiling derived, not frozen', () => {
    cmdConfig({ action: 'set', key: 'hint_stats.suppress_threshold_pct', value: '30' })
    cmdConfig({ action: 'set', key: 'hint_stats.suppress_threshold_pct', value: '5' })
    expect(stored()['hint_stats']).toEqual({ suppress_threshold_pct: 5 })
    invalidateConfigCache()
    expect(loadConfig().hint_stats.defiance_threshold_pct).toBe(95)
  })

  it('lowering the cache size, saving, then raising it does not leave the per-output cap low', () => {
    cmdConfig({ action: 'set', key: 'bash_compress.cache_max_bytes', value: '2097152' })
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(stored()['bash_compress']).toEqual({ cache_max_bytes: 2097152, max_lines: 200 })
    cmdConfig({ action: 'set', key: 'bash_compress.cache_max_bytes', value: '1073741824' })
    invalidateConfigCache()
    expect(loadConfig().bash_compress.cache_max_bytes_per_output).toBe(defaultConfig().bash_compress.cache_max_bytes_per_output)
  })

  it('the symbol-only size cut down to a lowered skip size is not stored either', () => {
    cmdConfig({ action: 'set', key: 'indexing.large_file_skip_kb', value: '100' })
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(stored()['indexing']).toEqual({ large_file_skip_kb: 100 })
  })

  it('a derived key the file spells out keeps the file value through a save, not the cut-down one', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\ncache_max_bytes = 2097152\ncache_max_bytes_per_output = 3145728\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(stored()['bash_compress']).toEqual({ cache_max_bytes: 2097152, cache_max_bytes_per_output: 3145728, max_lines: 200 })
  })

  it('a derived key named by the command is stored', () => {
    cmdConfig({ action: 'set', key: 'hint_stats.defiance_threshold_pct', value: '60' })
    expect(stored()['hint_stats']).toEqual({ defiance_threshold_pct: 60 })
  })
})
