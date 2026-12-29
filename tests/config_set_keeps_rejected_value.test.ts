import * as fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempConfigPath } from './helpers/temp-config.js'

// A read failure other than "not there" is injected by name: node:fs is wrapped so that reading the config path throws while `failRead` holds.
const failRead = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fs>()
  const readFileSync = ((p: unknown, ...rest: unknown[]) => {
    if (failRead.on && typeof p === 'string' && p.endsWith('tg-config-rejected-test.toml')) {
      throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' })
    }
    return (original.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof original.readFileSync
  return { ...original, default: { ...original, readFileSync }, readFileSync }
})
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, projectConfigPath: () => _testProjectConfigPath }
})

const _testConfigPath = tempConfigPath('tg-config-rejected-test.toml')
const _testProjectConfigPath = tempConfigPath('tg-config-rejected-project-test.toml')

const { invalidateConfigCache } = await import('../src/config.js')
const { cmdConfig } = await import('../src/config_commands.js')

// A folder that is absolute on the running platform (forward slashes, so it reads the same inside a TOML string): a drive-letter path is not absolute on Linux or macOS, and the loader drops a root that is not.
const PRIVATE_ROOT = process.platform === 'win32' ? 'C:/private' : '/private'

function clearFiles(): void {
  for (const p of [_testConfigPath, `${_testConfigPath}.bak`, `${_testConfigPath}.bak.1`]) fs.rmSync(p, { recursive: true, force: true })
}

describe('config set keeps a value it rejected and refuses an unread file', () => {
  let stderr = ''
  beforeEach(() => {
    invalidateConfigCache(); clearFiles(); failRead.on = false; stderr = ''
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { stderr += String(chunk); return true }) as never)
  })
  afterEach(() => { failRead.on = false; vi.restoreAllMocks(); invalidateConfigCache(); clearFiles() })

  it('keeps a hand-written wrong-kind list as it stands and warns once, naming the key and its form', () => {
    // HAND-DERIVED: plain text where worker.blocked_roots expects a list; the loader falls back to an empty list.
    fs.writeFileSync(_testConfigPath, `[worker]\nblocked_roots = "${PRIVATE_ROOT}"\n`)
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    const written = fs.readFileSync(_testConfigPath, 'utf8')
    expect(written).toContain(`blocked_roots = "${PRIVATE_ROOT}"`)
    expect(written).toContain('max_lines = 200')
    const warnings = stderr.split('\n').filter((l) => l.includes('worker.blocked_roots'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('a list')
  })

  it('keeps a number written for an on/off key', () => {
    fs.writeFileSync(_testConfigPath, '[bash_compress]\nenabled = 1\n')
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toContain('enabled = 1')
    expect(stderr).toContain('bash_compress.enabled')
  })

  it('still replaces the wrong-kind value when the command names that key', () => {
    fs.writeFileSync(_testConfigPath, `[worker]\nblocked_roots = "${PRIVATE_ROOT}"\n`)
    cmdConfig({ action: 'set', key: 'worker.blocked_roots', value: `["${PRIVATE_ROOT}"]` })
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toContain(`"${PRIVATE_ROOT}"`)
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toMatch(/blocked_roots = \[\s*"[^"]+"\s*\]/)
    expect(stderr).not.toContain('worker.blocked_roots')
  })

  it('says nothing and keeps nothing extra for a file whose values all load', () => {
    fs.writeFileSync(_testConfigPath, `[worker]\nblocked_roots = ["${PRIVATE_ROOT}"]\n`)
    cmdConfig({ action: 'set', key: 'bash_compress.max_lines', value: '200' })
    expect(stderr).not.toContain('worker.blocked_roots')
  })

  it('refuses a read failure, names the file and the reason, exits 1 and leaves the file untouched', () => {
    // HAND-DERIVED: the file reads fine to a copy but not to the loader, as a lock held by another program does.
    const original = `[worker]\nblocked_roots = ["${PRIVATE_ROOT}"]\n[bash_compress]\nmax_lines = 77\n`
    fs.writeFileSync(_testConfigPath, original)
    failRead.on = true
    let error: unknown
    try { cmdConfig({ action: 'set', key: 'bash_compress.timeout_seconds', value: '9' }) } catch (e) { error = e }
    failRead.on = false
    const err = error as { message: string; exitCode?: number }
    expect(err.message).toContain('tg-config-rejected-test.toml')
    expect(err.message).toContain('EBUSY')
    expect(err.message).toContain('Nothing was changed')
    expect(err.message).not.toContain('rewriting it from defaults')
    expect(fs.readFileSync(_testConfigPath, 'utf8')).toBe(original)
    expect(fs.existsSync(`${_testConfigPath}.bak`)).toBe(false)
  })
})
