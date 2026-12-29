import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { indexableDir, tempConfigPath } from './helpers/temp-config.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'
import type { HookEvent } from '../src/hook_registry.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-parse-fault.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-parse-fault-project.toml')

const config = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { drainOnce } = await import('../src/worker.js')
const { dirtyQueuePathFor } = await import('../src/dirty_queue.js')
const { workerErrorLogPath } = await import('../src/worker_lifecycle.js')
const { sessionStartHandler } = await import('../src/hooks_session_start.js')

// FORMAT-DERIVED: the two faults are the two hand-written lines of the report (report_404_Q39.md bug 2); a double-quoted TOML string reads a backslash as an escape (https://toml.io/en/v1.0.0#string), so both are invalid. The error text was captured from smol-toml.
const REGEX_TYPO = '[redaction]\ncustom_patterns = ["ACME-\\d{8}"]\n'
const PATH_TYPO = '[worker]\nblocked_roots = ["C:\\Users\\me\\private"]\n'
const GOOD = '[worker]\nblocked_roots = ["/keep/out"]\n'

let errLines: string[]
let errSpy: WriteSpy

function clearFiles(): void {
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`, _testProjectConfigPath]) fs.rmSync(p, { recursive: true, force: true })
}

// HAND-DERIVED: the shapes follow each host's documented session-start payload; the handler reads neither field.
const claudeCodeEvent: HookEvent = { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId: 'sess-a', agentId: undefined, raw: { hook_event_name: 'SessionStart', source: 'startup' } }
const copilotEvent: HookEvent = { eventName: 'session_start', toolName: undefined, toolInput: {}, sessionId: 'sess-b', agentId: undefined, raw: { hookEventName: 'sessionStart', source: 'new' } }

describe('a config.toml that does not parse', () => {
  beforeEach(() => {
    clearModuleCaches()
    clearFiles()
    errLines = []
    errSpy = spyOnWrite(process.stderr, errLines)
    vi.resetModules()
  })
  afterEach(() => {
    errSpy.mockRestore()
    clearModuleCaches()
    clearFiles()
  })

  it('names the line, and for a backslash fault the single-quote cure', () => {
    fs.writeFileSync(_testConfigPath, REGEX_TYPO)
    config.loadConfig()
    const notice = config.configFaultNotice?.() ?? ''
    expect(notice).toContain('line 2')
    expect(notice).toContain('single quotes')
    clearModuleCaches()
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    config.loadConfig()
    expect(config.configFaultNotice?.() ?? '').toContain('single quotes')
  })

  it('a process that had good settings keeps them until the file parses again', () => {
    fs.writeFileSync(_testConfigPath, GOOD)
    expect(config.loadConfig().worker.blocked_roots).toEqual(['/keep/out'])
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    expect(config.loadConfig().worker.blocked_roots).toEqual(['/keep/out'])
    expect(config.getLastConfigParseError()).not.toBeNull()
    fs.writeFileSync(_testConfigPath, '[worker]\nblocked_roots = ["/new/out"]\n')
    expect(config.loadConfig().worker.blocked_roots).toEqual(['/new/out'])
    expect(config.getLastConfigParseError()).toBeNull()
  })

  it('a process with no good settings falls back to the defaults', () => {
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    expect(config.loadConfig().worker.blocked_roots).toEqual([])
  })

  it('runExit and runExitText each warn once on stderr, however often they run', async () => {
    fs.writeFileSync(_testConfigPath, REGEX_TYPO)
    const { runExit, runExitText } = await import('../src/cli_dispatch.js')
    runExit(() => 0)
    runExitText(() => ({ text: 'ok', code: 0 }))
    runExit(() => 0)
    const warned = errLines.join('').split('\n').filter((l) => l.includes('config.toml failed to parse'))
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain('single quotes')
  })

  it('session start names it for Claude Code and Copilot CLI payloads', async () => {
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    for (const event of [claudeCodeEvent, copilotEvent]) {
      const out = await sessionStartHandler(event)
      const context = out.hookType === 'context' ? out.context : ''
      expect(context).toContain('config.toml failed to parse')
      expect(context).toContain('single quotes')
    }
  })

  it('the worker logs it once per file version and leaves the queue alone when it has no good settings', () => {
    const dir = indexableDir()
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    const index = vi.fn()
    drainOnce(dir, index, vi.fn())
    drainOnce(dir, index, vi.fn())
    const lines = (): string[] => fs.readFileSync(workerErrorLogPath(dir), 'utf8').split('\n').filter((l) => l.includes('config.toml failed to parse'))
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toContain('indexes nothing')
    clearModuleCaches()
    fs.writeFileSync(_testConfigPath, REGEX_TYPO)
    drainOnce(dir, index, vi.fn())
    expect(lines()).toHaveLength(2)
  })

  it('files queued while the file is broken stay queued and are indexed on the first drain after it parses', () => {
    const dir = indexableDir()
    const file = path.join(dir, 'queued_while_broken.ts')
    fs.writeFileSync(file, 'export const a = 1\n')
    const queuePath = dirtyQueuePathFor(dir)
    fs.mkdirSync(path.dirname(queuePath), { recursive: true })
    fs.writeFileSync(queuePath, `${file}\n`)
    fs.writeFileSync(_testConfigPath, PATH_TYPO)
    const index = vi.fn()
    drainOnce(dir, index, vi.fn())
    expect(index).not.toHaveBeenCalled()
    expect(fs.readFileSync(queuePath, 'utf8')).toContain('queued_while_broken.ts')
    clearModuleCaches()
    fs.writeFileSync(_testConfigPath, GOOD)
    drainOnce(dir, index, vi.fn())
    expect(index.mock.calls.map((c) => c[0] as string)).toContain(file)
  })
})
