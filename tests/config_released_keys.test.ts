// Rows for the keys older releases wrote: every key a release ever carried is a current key or a retired one, so validate never calls an untouched saved file wrong.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

const _testConfigPath = tempConfigPath('tg-released-keys.toml')

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import { cmdConfig } from '../src/config_commands.js'
import { defaultConfig, invalidateConfigCache } from '../src/config.js'
import { RETIRED_CONFIG_KEYS } from '../src/config_defaults.js'

// FORMAT-DERIVED: tests/fixtures/released_config_keys.json, the dotted keys of every release tag's defaults object, see its row in tests/fixtures/PROVENANCE.tsv.
const RELEASED: Record<string, { first: string; last: string }> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'released_config_keys.json'), 'utf8'),
).keys

function flatKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix === '' ? k : `${prefix}.${k}`
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) out.push(...flatKeys(v as Record<string, unknown>, full))
    else out.push(full)
  }
  return out
}

let stdoutLines: string[]
let writeSpy: WriteSpy

beforeEach(() => {
  stdoutLines = []
  writeSpy = spyOnWrite(process.stdout, stdoutLines)
  invalidateConfigCache()
  try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
  process.exitCode = undefined
})

afterEach(() => {
  writeSpy.mockRestore()
  invalidateConfigCache()
  process.exitCode = undefined
})

afterAll(() => {
  try { fs.unlinkSync(_testConfigPath) } catch { /* ok */ }
})

describe('keys older releases wrote', () => {
  it('every released key is a current key or a retired one', () => {
    const current = new Set(flatKeys(defaultConfig() as unknown as Record<string, unknown>))
    const gone = Object.keys(RELEASED).filter((k) => !current.has(k) && !RETIRED_CONFIG_KEYS.has(k))
    expect(gone.map((k) => `${k} (released ${RELEASED[k]!.first} to ${RELEASED[k]!.last})`)).toEqual([])
  })

  it('validate gives a saved file with the brief-named old keys nothing to report', () => {
    // HAND-DERIVED: the keys an old full-snapshot save wrote under hooks and compact_assist, beside one live key.
    const saved = '[hooks]\nwatchdog_ms = 5000\n\n[compact_assist]\ntriggers = ["a"]\nmin_events = 3\nmax_manifest_tokens = 400\ncompact_skip_ttl_secs = 60\nnoise_floor_tokens = 10\nedited_dir_group_threshold = 4\nmax_section_lines = 20\nwide_session_threshold = 8\norchestrator_commit_threshold = 2\nenabled = false\n'
    fs.writeFileSync(_testConfigPath, saved, 'utf8')
    cmdConfig({ action: 'validate' })
    expect(stdoutLines.join('')).toContain('no issues found')
    expect(process.exitCode).toBeUndefined()
  })

  it('a misspelled key is still reported as unknown', () => {
    // HAND-DERIVED: one letter off a retired key and one off a live key; neither is a key any release carried.
    fs.writeFileSync(_testConfigPath, '[compact_assist]\ntrigers = ["a"]\nenabld = true\n', 'utf8')
    cmdConfig({ action: 'validate' })
    const out = stdoutLines.join('')
    expect(out).toContain('compact_assist.trigers')
    expect(out).toContain('compact_assist.enabld')
    expect(process.exitCode).toBe(1)
  })
})
