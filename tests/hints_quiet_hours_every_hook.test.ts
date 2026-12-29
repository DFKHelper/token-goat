import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ConstantsModule from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quiet-'))
const TEST_CONFIG_PATH = path.join(DATA_DIR, 'config.toml')

vi.mock('../src/constants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstantsModule>()
  return { ...actual, dataDir: () => DATA_DIR, configPath: () => TEST_CONFIG_PATH }
})

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  const real = original['recordStat'] as (...args: unknown[]) => void
  return { ...original, recordStat: vi.fn((...args: unknown[]) => real(...args)) }
})

const { adviceOutput, recordHintStat, contextOutput } = await import('../src/hooks_common.js')
const { preBashHandler } = await import('../src/hooks_bash.js')
const { preGlobHandler } = await import('../src/hooks_glob.js')
const { recordStat } = await import('../src/stats.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { defaultConfig, invalidateConfigCache, saveConfig } = await import('../src/config.js')
const { makeHookEvent } = await import('./helpers/hook-event.js')

// HAND-DERIVED: the window "22:00-06:00" wraps midnight and is half-open, so 22:00 is inside and 06:00 is outside; the clock is pinned with fake timers, never the real one.
const WINDOW = '22:00-06:00'

function setQuietHours(spec: string): void {
  const cfg = defaultConfig()
  cfg.hints.quiet_hours = spec
  saveConfig(cfg)
  invalidateConfigCache()
}

function at(hhmm: string): void {
  const [h, m] = hhmm.split(':').map(Number)
  vi.setSystemTime(new Date(2026, 0, 15, h, m, 0))
}

function bashEvent(command: string, harness?: string): HookEvent {
  return makeHookEvent({ toolName: 'Bash', toolInput: { command }, sessionId: 'quiet-hours', agentId: undefined, raw: harness === undefined ? {} : { _tg_harness: harness } })
}

describe('hints.quiet_hours at the shared advice builder', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    clearModuleCaches()
    setQuietHours(WINDOW)
    vi.mocked(recordStat).mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['21:59', false],
    ['22:00', true],
    ['23:59', true],
    ['00:00', true],
    ['05:59', true],
    ['06:00', false],
  ])('at %s the advice is silent: %s', (clock, silent) => {
    at(clock)
    const out = adviceOutput('use fd', ['a.ts'])
    expect(out.hookType).toBe(silent ? 'pass' : 'context')
    recordHintStat()
    expect(vi.mocked(recordStat).mock.calls.length).toBe(silent ? 0 : 1)
  })

  it('a plain contextOutput (a recall note) is untouched inside the window', () => {
    at('23:30')
    const out = contextOutput('Use `token-goat bash-output abc123` to recall it.')
    expect(out.hookType).toBe('context')
  })

  it.each(['claudecode', 'copilot_cli', 'codex', 'vscode'])('the find advice is silent inside the window on %s and kept outside it', (harness) => {
    at('23:30')
    expect(preBashHandler(bashEvent('find src/ -name "*.ts"', harness)).hookType).toBe('pass')
    at('12:00')
    const out = preBashHandler(bashEvent('find src/ -name "*.ts"', harness))
    expect(out.hookType).toBe('context')
  })

  it('a refusal of a whole-file read stays a refusal inside the window', () => {
    at('23:30')
    expect(preBashHandler(bashEvent('cat src/hooks_bash.ts')).hookType).toBe('deny')
  })

  const sessionHints = (): number => vi.mocked(recordStat).mock.calls.filter((c) => c[0] === 'session_hint').length

  it('the session_hint stat counts the find advice only when it is given, and a refusal always', () => {
    at('23:30')
    vi.mocked(recordStat).mockClear()
    expect(preBashHandler(bashEvent('find src/ -name "*.ts"')).hookType).toBe('pass')
    expect(sessionHints()).toBe(0)
    expect(preBashHandler(bashEvent('cat src/hooks_bash.ts')).hookType).toBe('deny')
    expect(sessionHints()).toBe(1)
    at('12:00')
    expect(preBashHandler(bashEvent('find src/ -name "*.ts"')).hookType).toBe('context')
    expect(sessionHints()).toBe(2)
  })

  it('the session_hint stat counts a cd-prefixed cat advice only outside the window', () => {
    at('23:30')
    vi.mocked(recordStat).mockClear()
    expect(preBashHandler(bashEvent('cd src && cat hooks_bash.ts')).hookType).toBe('pass')
    expect(sessionHints()).toBe(0)
    at('12:00')
    expect(preBashHandler(bashEvent('cd src && cat hooks_bash.ts')).hookType).toBe('context')
    expect(sessionHints()).toBe(1)
  })

  it('the broad-glob advice is silent inside the window and kept outside it', () => {
    const glob = (): HookEvent => makeHookEvent({ toolName: 'Glob', toolInput: { pattern: '**/*', path: '.' }, sessionId: 'quiet-hours' })
    at('23:30')
    expect(preGlobHandler(glob()).hookType).toBe('pass')
    at('12:00')
    expect(preGlobHandler(glob()).hookType).toBe('context')
  })
})
