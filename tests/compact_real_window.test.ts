/** Pressure is judged against the window the harness really compacts at, not the 660,000 base scaled by a multiplier. */

import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-real-window-config.toml')
const _testProjectConfigPath = tempConfigPath('tg-real-window-project-config.toml')

import { getContextPressure, getEffectiveAutoTriggerWindow, getRollingCompactionDirective } from '../src/compact.js'
import { cmdCompactHint } from '../src/cache_session_commands.js'
import { invalidateConfigCache } from '../src/config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

let tmpDir: string
let savedHarness: string | undefined
let writeSpy: WriteSpy
let stdoutLines: string[]

/** HAND-DERIVED: one assistant record whose usage fields sum to `total`, in the shape tests/fixtures/transcript_usage_capture.jsonl (CAPTURE) shows. */
function transcriptWithPrompt(total: number): string {
  const file = path.join(tmpDir, `t-${total}.jsonl`)
  const usage = { input_tokens: total - 3, cache_creation_input_tokens: 1, cache_read_input_tokens: 1, output_tokens: 1 }
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { usage } }) + '\n', 'utf8')
  return file
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-real-window-'))
  savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
  for (const p of [_testConfigPath, _testProjectConfigPath]) fs.rmSync(p, { force: true })
  invalidateConfigCache()
  stdoutLines = []
  writeSpy = spyOnWrite(process.stdout, stdoutLines)
})

afterEach(() => {
  writeSpy.mockRestore()
  if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
  for (const p of [_testConfigPath, _testProjectConfigPath]) fs.rmSync(p, { force: true })
  invalidateConfigCache()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('Claude Code pressure against the real window', () => {
  it('a 150,000-token prompt is above the lowest tier and the directive stops retaining recent output', () => {
    const pressure = getContextPressure(undefined, transcriptWithPrompt(150_000))
    expect(pressure.tier).not.toBe('cool')
    expect(pressure.fillFraction).toBeCloseTo(150_000 / 165_000, 5)
    expect(getRollingCompactionDirective(pressure)).not.toContain('Retain recent stdout')
  })

  // CAPTURE: 165,317 is the median prompt size of 375 real automatic compactions (source: report_401_P3.md, bug 1).
  it('the median prompt of a real compaction reaches the top tier', () => {
    const pressure = getContextPressure(undefined, transcriptWithPrompt(165_317))
    expect(pressure.tier).toBe('critical')
    expect(pressure.fillFraction).toBeCloseTo(165_317 / 165_000, 5)
  })

  it('30,000 tokens stays in the lowest tier', () => {
    expect(getContextPressure(undefined, transcriptWithPrompt(30_000)).tier).toBe('cool')
  })

  it('300,000 tokens is judged against the larger window', () => {
    const pressure = getContextPressure(undefined, transcriptWithPrompt(300_000))
    expect(pressure.fillFraction).toBeCloseTo(300_000 / 965_000, 5)
    expect(pressure.tier).toBe('cool')
  })

  it('a session with no readable transcript keeps the old window', () => {
    const pressure = getContextPressure({ loadedSkillTotalTokens: 100 }, path.join(tmpDir, 'missing.jsonl'))
    expect(pressure.fillFraction).toBeCloseTo((100 + 10_800) / (660_000 * 2.0), 5)
    expect(getEffectiveAutoTriggerWindow(null)).toBe(1_320_000)
  })

  it('a multiplier the user set keeps its meaning', () => {
    fs.writeFileSync(_testConfigPath, '[compact_assist]\nauto_trigger_multiplier = 3.0\n', 'utf8')
    invalidateConfigCache()
    const pressure = getContextPressure(undefined, transcriptWithPrompt(150_000))
    expect(pressure.fillFraction).toBeCloseTo(150_000 / 1_980_000, 5)
  })

  it('another host keeps its own window', () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'codex'
    const pressure = getContextPressure(undefined, transcriptWithPrompt(150_000))
    expect(pressure.fillFraction).toBeCloseTo(150_000 / (660_000 * 1.5), 5)
  })

  it('the legacy window the manifest budget uses keeps a 150,000-token Claude Code prompt on cool', () => {
    const pressure = getContextPressure(undefined, transcriptWithPrompt(150_000), { legacyWindow: true })
    expect(pressure.tier).toBe('cool')
    expect(pressure.fillFraction).toBeCloseTo(150_000 / 1_320_000, 5)
  })

  it('compact-hint --trigger auto names 165,000 for a 150,000-token prompt', () => {
    cmdCompactHint({ sessionId: transcriptWithPrompt(150_000), trigger: 'auto' })
    const out = stdoutLines.join('')
    expect(out).toMatch(/Auto-compact at 165,000 tokens; ~15,000 remaining/)
  })
})
