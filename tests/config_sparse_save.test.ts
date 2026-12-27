import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import { parse } from 'smol-toml'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-sparse-test.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-sparse-project-test.toml')

import { defaultConfig, invalidateConfigCache, loadConfig, loadPersistedConfig, numericFieldBounds, saveConfig, validateEnumField } from '../src/config.js'
import { cmdConfig } from '../src/config_commands.js'

// Provenance: HAND-DERIVED. Counts are of TOML assignment lines computed from the input, independent of the serializer; the 123-assignment figure for the old full snapshot is a CAPTURE of `config set bash_compress.max_lines 200` on an empty isolated home against the 2.9.29 bundle.
function assignmentLines(text: string): string[] {
  return text.split('\n').filter((l) => /^[A-Za-z0-9_]+\s*=/.test(l))
}

describe('saveConfig writes sparsely', () => {
  beforeEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
    try { fs.unlinkSync(_testProjectConfigPath) } catch { /* ok */ }
  })
  afterEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })

  it('config set from an empty config writes exactly one assignment', () => {
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    const text = fs.readFileSync(_testConfigPath, 'utf8')
    expect(assignmentLines(text)).toEqual(['max_lines = 200'])
    expect(text).not.toMatch(/latency_budget_ms|max_image_pixels|confine_reads_to_project_root/)
  })

  it('config set to a value equal to the default still writes it (the user chose it explicitly)', () => {
    const def = defaultConfig().bash_compress.max_lines
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: String(def) })
    expect(assignmentLines(fs.readFileSync(_testConfigPath, 'utf8'))).toEqual([`max_lines = ${def}`])
  })

  it('a default-equal key already present in the raw file survives an unrelated save', () => {
    const def = defaultConfig().hooks.latency_budget_ms
    fs.writeFileSync(_testConfigPath, `[hooks]\nlatency_budget_ms = ${def}\n`, 'utf8')
    invalidateConfigCache()
    const cfg = loadPersistedConfig()
    cfg.compact_assist.max_manifest_chars = 4242
    saveConfig(cfg)
    const raw = parse(fs.readFileSync(_testConfigPath, 'utf8')) as Record<string, Record<string, unknown>>
    expect(raw['hooks']?.['latency_budget_ms']).toBe(def)
    expect(raw['compact_assist']?.['max_manifest_chars']).toBe(4242)
    expect(assignmentLines(fs.readFileSync(_testConfigPath, 'utf8'))).toHaveLength(2)
  })

  it('a sparse save round-trips: loadConfig before and after is deep-equal for a mixed default and non-default file', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\nmax_lines = 321\nenabled = true\n[hooks]\nlatency_budget_ms = 777\n', 'utf8')
    invalidateConfigCache()
    const before = structuredClone(loadConfig())
    saveConfig(loadPersistedConfig())
    invalidateConfigCache()
    expect(loadConfig()).toEqual(before)
  })

  it('image_shrink.max_image_pixels: the stale 16000000 snapshot loads as the current default, other values are kept', () => {
    fs.writeFileSync(_testConfigPath, '[image_shrink]\nmax_image_pixels = 16000000\n', 'utf8')
    invalidateConfigCache()
    expect(loadConfig().image_shrink.max_image_pixels).toBe(64_000_000)
    fs.writeFileSync(_testConfigPath, '[image_shrink]\nmax_image_pixels = 20000000\n', 'utf8')
    invalidateConfigCache()
    expect(loadConfig().image_shrink.max_image_pixels).toBe(20_000_000)
  })
})

describe('saveConfig keeps the keys and sections this build does not model', () => {
  beforeEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })
  afterEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })

  it('an unknown key in a known section and an unknown section survive a config set', () => {
    fs.writeFileSync(_testConfigPath, '[compact_assist]\nfuture_key = "kept"\n\n[future_section]\nanswer = 42\n', 'utf8')
    invalidateConfigCache()
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    const raw = parse(fs.readFileSync(_testConfigPath, 'utf8')) as Record<string, Record<string, unknown>>
    expect(raw['compact_assist']?.['future_key']).toBe('kept')
    expect(raw['future_section']).toEqual({ answer: 42 })
    expect(raw['bash_compress']?.['max_lines']).toBe(200)
  })

  it('a retired key is still dropped on save, so carrying unknown keys does not revive it', () => {
    fs.writeFileSync(_testConfigPath, '[stats]\nrecord_zero_savings = true\n', 'utf8')
    invalidateConfigCache()
    saveConfig(loadPersistedConfig())
    const raw = parse(fs.readFileSync(_testConfigPath, 'utf8')) as Record<string, unknown>
    expect(raw['stats']).toBeUndefined()
  })
})

/** Every leaf of the default config as [dotted key, default], read from defaultConfig() itself, so a key added later is covered with no list kept here. */
function defaultLeaves(obj: Record<string, unknown>, prefix = ''): Array<[string, unknown]> {
  return Object.entries(obj).flatMap(([k, v]): Array<[string, unknown]> => {
    const dotted = prefix === '' ? k : `${prefix}.${k}`
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? defaultLeaves(v as Record<string, unknown>, dotted) : [[dotted, v]]
  })
}

/** A value `config set` must accept for `key` that differs from its default, chosen from the field's own declared bounds, enum or type. `text` is what the command receives; `expected` is what must reload. */
function otherValidValue(key: string, def: unknown): { text: string; expected: unknown } {
  if (typeof def === 'boolean') return { text: String(!def), expected: !def }
  if (typeof def === 'number') {
    const bounds = numericFieldBounds(key)
    // def + 1 keeps the value clear of cross-key clamps (e.g. keep_lines must stay below min_lines), unless it leaves the bounds.
    const n = bounds && def + 1 > bounds.max ? bounds.min : def + 1
    return { text: String(n), expected: n }
  }
  if (Array.isArray(def)) {
    if (def.some((x) => x !== null && typeof x === 'object')) {
      const table = [{ keywords: ['x-value'], hint: 'x-value' }]
      return { text: JSON.stringify(table), expected: table }
    }
    const list = typeof def[0] === 'number' ? [1, 2] : ['/data']
    return { text: JSON.stringify(list), expected: list }
  }
  if (typeof def === 'string') {
    const allowed = validateEnumField(key, 'x-value')
    const text = allowed === undefined ? 'x-value' : (allowed.find((v) => v !== def) ?? def)
    return { text, expected: text }
  }
  throw new Error(`no test value for ${key}: default has type ${typeof def}`)
}

const DEFAULT_KEY_LEAVES = defaultLeaves(defaultConfig() as unknown as Record<string, unknown>)

describe('config set saves every default key, and a reload returns the value set', () => {
  beforeEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
    try { fs.unlinkSync(_testProjectConfigPath) } catch { /* ok */ }
  })
  afterEach(() => {
    invalidateConfigCache()
    try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  })

  // A floor on the walked table: a default config with no leaves would register zero cases and still report green.
  it('walks at least 100 default keys', () => {
    expect(DEFAULT_KEY_LEAVES.length).toBeGreaterThanOrEqual(100)
  })

  // A key `config set` refuses is an honest answer and must leave config.toml unchanged; a save that does not reload as set is the defect.
  it.each(DEFAULT_KEY_LEAVES)('%s', (key, def) => {
    const { text, expected } = otherValidValue(key, def)
    const readOrEmpty = (): string => (fs.existsSync(_testConfigPath) ? fs.readFileSync(_testConfigPath, 'utf8') : '')
    const before = readOrEmpty()
    try {
      cmdConfig({ action: 'set', key, value: text })
    } catch {
      expect(readOrEmpty()).toBe(before)
      return
    }
    invalidateConfigCache()
    let got: unknown = loadPersistedConfig()
    for (const part of key.split('.')) got = (got as Record<string, unknown>)[part]
    expect(got).toEqual(expected)
  })
})
