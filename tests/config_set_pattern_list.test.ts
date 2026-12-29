import * as fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-pattern-list.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-pattern-list-project.toml')

const { invalidateConfigCache, loadConfig } = await import('../src/config.js')
const { cmdConfig } = await import('../src/config_commands.js')
const { redactSecrets } = await import('../src/secret_redact.js')

// HAND-DERIVED: `{8,}` is the regex quantifier range "eight or more"; the pattern is one regex, not two.
const BRACE_PATTERN = 'EMP-[0-9]{8,}'
// HAND-DERIVED: a comma inside a character class is a literal comma of the character class.
const CLASS_PATTERN = 'ACCT-[0-9,]+X'

let stdoutLines: string[]
let writeSpy: WriteSpy
let errSpy: WriteSpy

function clearFiles(): void {
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`, _testProjectConfigPath]) fs.rmSync(p, { recursive: true, force: true })
}

describe('config set on a list whose entries may hold a comma', () => {
  beforeEach(() => {
    invalidateConfigCache()
    clearFiles()
    stdoutLines = []
    writeSpy = spyOnWrite(process.stdout, stdoutLines)
    errSpy = spyOnWrite(process.stderr, [])
  })
  afterEach(() => {
    writeSpy.mockRestore()
    errSpy.mockRestore()
    invalidateConfigCache()
    clearFiles()
  })

  it('keeps a pattern holding {8,} as one entry', () => {
    cmdConfig({ action: 'set', key: 'redaction.custom_patterns', value: BRACE_PATTERN })
    invalidateConfigCache()
    expect(loadConfig().redaction.custom_patterns).toEqual([BRACE_PATTERN])
  })

  it('keeps a pattern with a comma in a class as one entry', () => {
    cmdConfig({ action: 'set', key: 'redaction.custom_patterns', value: CLASS_PATTERN })
    invalidateConfigCache()
    expect(loadConfig().redaction.custom_patterns).toEqual([CLASS_PATTERN])
  })

  it('splits two patterns on two lines and prints the count and each pattern', () => {
    cmdConfig({ action: 'set', key: 'redaction.custom_patterns', value: `${BRACE_PATTERN}\n${CLASS_PATTERN}` })
    invalidateConfigCache()
    expect(loadConfig().redaction.custom_patterns).toEqual([BRACE_PATTERN, CLASS_PATTERN])
    const out = stdoutLines.join('')
    expect(out).toContain('2 patterns')
    expect(out.split('\n')).toContain(`  ${BRACE_PATTERN}`)
    expect(out.split('\n')).toContain(`  ${CLASS_PATTERN}`)
  })

  it('still takes a JSON array', () => {
    cmdConfig({ action: 'set', key: 'redaction.custom_patterns', value: JSON.stringify([BRACE_PATTERN, CLASS_PATTERN]) })
    invalidateConfigCache()
    expect(loadConfig().redaction.custom_patterns).toEqual([BRACE_PATTERN, CLASS_PATTERN])
  })

  it('still splits another string list on commas', () => {
    cmdConfig({ action: 'set', key: 'bash_compress.disabled_filters', value: 'git, npm' })
    invalidateConfigCache()
    expect(loadConfig().bash_compress.disabled_filters).toEqual(['git', 'npm'])
  })

  it('hides a secret of that shape in a real read afterwards', () => {
    cmdConfig({ action: 'set', key: 'redaction.custom_patterns', value: BRACE_PATTERN })
    invalidateConfigCache()
    const out = redactSecrets('id EMP-123456789 end }').text
    expect(out).not.toContain('EMP-123456789')
    expect(out).toContain('end }')
  })
})
