import type * as ChildProcess from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnSync = vi.fn()
const execFile = vi.fn()
vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof ChildProcess>()), spawnSync: (...a: unknown[]) => spawnSync(...a), execFile: (...a: unknown[]) => execFile(...a) }))

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
// HAND-DERIVED: the three variables processKeyOf joins into a session key; the values are synthetic.
const sessionEnv = (n: number): NodeJS.ProcessEnv => ({ CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: String(4000 + n), CLAUDE_CODE_SESSION_ID: `turns-${n}` })
const printed = (line: string): { error: undefined; status: number; stdout: string } => ({ error: undefined, status: 0, stdout: `${line}\r\n` })

beforeEach(async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  spawnSync.mockReset()
  execFile.mockReset()
  const mod = await import('../src/claude_hidden_rules.js')
  mod.resetHiddenRuleCache()
})

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
})

describe('one answer per session in the hidden rule caches', () => {
  it('two sessions taking turns four times start two process queries', async () => {
    const { commandLineRuleSource } = await import('../src/claude_hidden_rules.js')
    spawnSync.mockReturnValue(printed('claude.exe --model opus'))
    for (let i = 0; i < 4; i++) {
      expect(commandLineRuleSource(sessionEnv(1))).toBeNull()
      expect(commandLineRuleSource(sessionEnv(2))).toBeNull()
    }
    expect(spawnSync).toHaveBeenCalledTimes(2)
  })

  it('keeps at most 32 sessions: the 33rd drops the first', async () => {
    const { commandLineRuleSource } = await import('../src/claude_hidden_rules.js')
    spawnSync.mockReturnValue(printed('claude.exe --model opus'))
    for (let n = 1; n <= 33; n++) commandLineRuleSource(sessionEnv(n))
    expect(spawnSync).toHaveBeenCalledTimes(33)
    commandLineRuleSource(sessionEnv(33))
    commandLineRuleSource(sessionEnv(2))
    expect(spawnSync, 'the newest and the second stay').toHaveBeenCalledTimes(33)
    commandLineRuleSource(sessionEnv(1))
    expect(spawnSync, 'the first was dropped and is read again').toHaveBeenCalledTimes(34)
  })

  it('keeps nothing from a query that gave nothing, whatever other sessions hold', async () => {
    const { commandLineRuleSource } = await import('../src/claude_hidden_rules.js')
    spawnSync.mockReturnValueOnce(printed('claude.exe --model opus'))
    spawnSync.mockReturnValueOnce({ error: new Error('ETIMEDOUT'), status: null, stdout: '' })
    spawnSync.mockReturnValue(printed('claude.exe --model opus'))
    commandLineRuleSource(sessionEnv(1))
    expect(commandLineRuleSource(sessionEnv(2))).toBe('claude command line unreadable')
    expect(commandLineRuleSource(sessionEnv(2))).toBeNull()
    expect(spawnSync).toHaveBeenCalledTimes(3)
  })

  it('two overlapping primes for one session start one query', async () => {
    const { primeProcessReason, commandLineRuleSource } = await import('../src/claude_hidden_rules.js')
    const callbacks: ((e: Error | null, out: string) => void)[] = []
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => { callbacks.push(cb) })
    const first = primeProcessReason(sessionEnv(1))
    const second = primeProcessReason(sessionEnv(1))
    expect(execFile).toHaveBeenCalledTimes(1)
    callbacks[0]!(null, 'claude.exe --model opus\r\n')
    await Promise.all([first, second])
    expect(commandLineRuleSource(sessionEnv(1))).toBeNull()
    expect(spawnSync).not.toHaveBeenCalled()
  })

  it('a prime that failed does not block the next prime for that session', async () => {
    const { primeProcessReason } = await import('../src/claude_hidden_rules.js')
    execFile.mockImplementationOnce((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => cb(new Error('ETIMEDOUT'), ''))
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => cb(null, 'claude.exe --model opus\r\n'))
    await primeProcessReason(sessionEnv(1))
    await primeProcessReason(sessionEnv(1))
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('two sessions taking turns scan the fixed folders once each, and a reset empties every cache', async () => {
    const { hiddenRuleSource, resetHiddenRuleCache } = await import('../src/claude_hidden_rules.js')
    const configDir = vi.fn(() => 'Z:/tg-no-such-config-dir')
    const helpers = { configDir, managedDirs: () => [], selfAndAncestors: (d: string) => [d], sourceAllowed: () => true, runGit: () => ({ exitCode: 1, stdout: '' }) }
    const ask = (n: number): string | null => hiddenRuleSource('Z:/tg-no-such-project', undefined, sessionEnv(n), helpers, { filesOnly: true, now: 1000 })
    for (let i = 0; i < 3; i++) {
      ask(1)
      ask(2)
    }
    expect(configDir).toHaveBeenCalledTimes(2)
    resetHiddenRuleCache()
    ask(1)
    ask(2)
    expect(configDir, 'a reset empties the fixed-folder answers of both sessions').toHaveBeenCalledTimes(4)
  })
})
