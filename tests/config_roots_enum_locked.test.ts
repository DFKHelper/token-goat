import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-roots.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-roots-project.toml')

const config = await import('../src/config.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { stripLockedProjectKeys, PROJECT_LOCKED_KEYS } = await import('../src/config_project.js')
const { isUnderBlockedRoot } = await import('../src/util.js')
const { cmdConfig } = await import('../src/config_commands.js')

// HAND-DERIVED: the home folder is os.homedir(), which is what a shell expands a leading ~ to; the rows follow the brief's case list for w496 (settings that are kept, matched and checked), computed independently of the loader.
const HOME = os.homedir()
const ABS = path.resolve(path.sep, 'tg-roots-abs', 'out')

beforeEach(() => {
  clearModuleCaches()
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`, _testProjectConfigPath]) fs.rmSync(p, { recursive: true, force: true })
})
afterEach(() => {
  clearModuleCaches()
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`, _testProjectConfigPath]) fs.rmSync(p, { recursive: true, force: true })
})

describe('a leading ~ in an excluded or allowed folder', () => {
  it('matches the home folder once the file loads', () => {
    fs.writeFileSync(_testConfigPath, `[worker]\nblocked_roots = ["~/private", "${ABS.replace(/\\/g, '/')}"]\n[mcp]\nallowed_roots = ["~/work"]\n`)
    const cfg = config.loadConfig()
    expect(cfg.worker.blocked_roots[0]).toBe(path.join(HOME, 'private'))
    expect(cfg.mcp.allowed_roots[0]).toBe(path.join(HOME, 'work'))
    expect(isUnderBlockedRoot(path.join(HOME, 'private', 'a.ts'), cfg.worker.blocked_roots)).toBe(true)
    expect(isUnderBlockedRoot(path.join(HOME, 'other', 'a.ts'), cfg.worker.blocked_roots)).toBe(false)
    expect(isUnderBlockedRoot(path.join(ABS, 'a.ts'), cfg.worker.blocked_roots)).toBe(true)
  })

  it('config set keeps two ~ entries and refuses a relative one', async () => {
    fs.writeFileSync(_testConfigPath, '')
    const writes: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s: unknown) => { writes.push(String(s)); return true })
    try {
      cmdConfig({ action: 'set', key: 'worker.blocked_roots', value: '~/a,~/b' })
    } finally {
      spy.mockRestore()
    }
    clearModuleCaches()
    expect(config.loadConfig().worker.blocked_roots).toEqual([path.join(HOME, 'a'), path.join(HOME, 'b')])
    clearModuleCaches()
    expect(() => cmdConfig({ action: 'set', key: 'worker.blocked_roots', value: 'node_modules' })).toThrow(/absolute/)
  })
})

describe('an enum key set to the value it already holds', () => {
  it('is checked against the allowed list', () => {
    const persisted = config.buildPersistedConfig({ worker: { priority: 'high' }, compact_assist: { harness: 'claude' } })
    expect(config.globalValueRejection('worker.priority', 'high', persisted as unknown as Record<string, unknown>)).not.toBeNull()
    expect(config.globalValueRejection('compact_assist.harness', 'claude', persisted as unknown as Record<string, unknown>)).not.toBeNull()
    const good = config.buildPersistedConfig({ worker: { priority: 'low' } })
    expect(config.globalValueRejection('worker.priority', 'low', good as unknown as Record<string, unknown>)).toBeNull()
  })
})

function captureStdout(run: () => void): string {
  const writes: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s: unknown) => { writes.push(String(s)); return true })
  try { run() } finally { spy.mockRestore() }
  return writes.join('')
}

describe('config validate, doctor and later saves', () => {
  it('validate and doctor name a folder entry that is neither absolute nor a ~ path', async () => {
    fs.writeFileSync(_testConfigPath, '[worker]\nblocked_roots = ["node_modules", "~/ok"]\n[mcp]\nallowed_roots = ["work"]\n')
    const text = captureStdout(() => { cmdConfig({ action: 'validate' }) })
    expect(text).toContain('worker.blocked_roots')
    expect(text).toContain('node_modules')
    expect(text).toContain('mcp.allowed_roots')
    expect(text).not.toContain('~/ok')
    const { checkConfigValid } = await import('../src/cli_doctor.js')
    const result = checkConfigValid(_testConfigPath)
    expect(result.status).toBe('warn')
    expect(result.message).toContain('node_modules')
  })

  it('validate prints the fault for worker.priority = "high" held as the loader reads it', () => {
    fs.writeFileSync(_testConfigPath, '[worker]\npriority = "high"\n')
    const text = captureStdout(() => { cmdConfig({ action: 'validate' }) })
    expect(text).toContain('worker.priority')
  })

  it('config set of a different key leaves ~/private in the file as typed', () => {
    fs.writeFileSync(_testConfigPath, '[worker]\nblocked_roots = ["~/private"]\n')
    captureStdout(() => { cmdConfig({ action: 'set', key: 'worker.max_pool_workers', value: '3' }) })
    const saved = fs.readFileSync(_testConfigPath, 'utf8')
    expect(saved).toContain('~/private')
    expect(saved).not.toContain(HOME.replace(/\\/g, '/'))
  })
})

describe('keys only the global config may set', () => {
  it.each(['hooks.server', 'worker.priority', 'worker.max_pool_workers', 'worker.embed_threads'])('%s is locked out of a project file', (key) => {
    expect(PROJECT_LOCKED_KEYS).toContain(key)
    const [section, name] = key.split('.') as [string, string]
    const { dropped } = stripLockedProjectKeys({ [section]: { [name]: 1 } })
    expect(dropped).toContain(key)
  })
})
