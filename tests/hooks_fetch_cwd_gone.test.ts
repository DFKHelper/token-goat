import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { isFenced } from './helpers/unfence.js'

// Redirects configPath() to a per-test-file temp file so the user config can carry a deny list and a custom redaction pattern deterministically.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

const _testConfigPath = tempConfigPath('tg-hooks-fetch-cwd-gone-config.toml')

import type { HookEvent } from '../src/hook_registry.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { postFetchHandler, preFetchHandler } from '../src/hooks_fetch.js'
import { clearModuleCaches } from '../src/reset.js'

// HAND-DERIVED: stands in for libuv's uv_cwd failure on a deleted working directory (process.cwd() throws ENOENT, which is what resolveConfigProjectRoot reads); the message text is never asserted. A real deleted cwd cannot be built here, since Windows refuses to remove the directory a process stands in.
function cwdGone(): void {
  vi.spyOn(process, 'cwd').mockImplementation(() => {
    throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' })
  })
}

// HAND-DERIVED: ZZSECRET plus digits matches no built-in redaction pattern, so only the user's custom pattern can redact it.
const SECRET = 'ZZSECRET12345'
const PAGE = `<html><body><p>Deploy token: ${SECRET} and the notes that follow.</p></body></html>`
const LONG_PAGE = `<html><body><p>Deploy token: ${SECRET} and the notes that follow.</p>${'<p>filler line of text</p>'.repeat(80)}</body></html>`

function preEvent(url: string, raw: Record<string, unknown> = {}): HookEvent {
  return { eventName: 'pre_tool_use', toolName: 'WebFetch', toolInput: { url }, sessionId: 'cwd-gone-session', agentId: undefined, raw }
}

function postEvent(body: string, sessionId: string): HookEvent {
  return { eventName: 'post_tool_use', toolName: 'WebFetch', toolInput: { url: 'https://example.com/deploy-notes' }, sessionId, agentId: undefined, raw: { tool_response: body } }
}

function saveUserConfig(edit: (cfg: ReturnType<typeof defaultConfig>) => void): void {
  const cfg = defaultConfig()
  edit(cfg)
  saveConfig(cfg)
  invalidateConfigCache()
}

beforeEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  clearModuleCaches()
  invalidateConfigCache()
  try {
    fs.unlinkSync(_testConfigPath)
  } catch {
    // no config file written
  }
})

describe('preFetchHandler with the working directory gone', () => {
  it('control: a readable working directory applies the user deny list', () => {
    saveUserConfig((cfg) => { cfg.webfetch.deny = ['*evil.example*'] })
    expect(preFetchHandler(preEvent('https://evil.example/page')).hookType).toBe('deny')
  })

  it('control: a readable working directory passes a URL the deny list does not name', () => {
    saveUserConfig((cfg) => { cfg.webfetch.deny = ['*evil.example*'] })
    expect(preFetchHandler(preEvent('https://good.example/page')).hookType).toBe('pass')
  })

  it('still applies the user deny list when process.cwd() throws', () => {
    saveUserConfig((cfg) => { cfg.webfetch.deny = ['*evil.example*'] })
    cwdGone()
    expect(() => process.cwd()).toThrow('uv_cwd')
    const result = preFetchHandler(preEvent('https://evil.example/page'))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('matches a configured webfetch.deny pattern')
  })

  it('still applies the user allow list when process.cwd() throws', () => {
    saveUserConfig((cfg) => { cfg.webfetch.allow = ['https://trusted.example*'] })
    cwdGone()
    expect(preFetchHandler(preEvent('https://other.example/page')).hookType).toBe('deny')
    expect(preFetchHandler(preEvent('https://trusted.example/page')).hookType).toBe('pass')
  })
})

describe('preFetchHandler reads the project the event names', () => {
  let project = ''

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fetch-event-cwd-'))
  })

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true })
  })

  it('takes web_dedup_min_bytes from the event cwd project rather than the process working directory', async () => {
    // FORMAT-DERIVED: hints.web_dedup_min_bytes is bounded 0..100000 in src/config.ts and is not a project-locked key (src/config_project.ts PROJECT_LOCKED_KEYS).
    fs.writeFileSync(path.join(project, '.token-goat.toml'), '[hints]\nweb_dedup_min_bytes = 100000\n')
    const seeded = await postFetchHandler(postEvent(LONG_PAGE, 'cwd-gone-session'))
    expect(seeded.hookType).toBe('rewriteOutput')
    const url = 'https://example.com/deploy-notes'
    // Without an event cwd the default floor (200 bytes) applies and the cached copy is recalled.
    expect(preFetchHandler(preEvent(url)).hookType).toBe('deny')
    // With the event cwd the project's 100000-byte floor applies and the page is fetched again.
    expect(preFetchHandler(preEvent(url, { cwd: project })).hookType).toBe('pass')
  })
})

describe('postFetchHandler with the working directory gone', () => {
  it.each([
    ['a short page with a session', PAGE, 'cwd-gone-short'],
    ['a long page with a session', LONG_PAGE, 'cwd-gone-long'],
    ['a short page with no session', PAGE, ''],
  ])('control: with a readable working directory the custom pattern redacts %s', async (_label, page, sessionId) => {
    saveUserConfig((cfg) => { cfg.redaction.custom_patterns = ['ZZSECRET[0-9]+'] })
    const result = await postFetchHandler(postEvent(page, sessionId))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(isFenced(result.updatedOutput)).toBe(true)
    expect(result.updatedOutput).not.toContain(SECRET)
  })

  it.each([
    ['a short page with a session', PAGE, 'cwd-gone-short'],
    ['a long page with a session', LONG_PAGE, 'cwd-gone-long'],
    ['a short page with no session', PAGE, ''],
  ])('still redacts the user custom pattern from %s when process.cwd() throws', async (_label, page, sessionId) => {
    saveUserConfig((cfg) => { cfg.redaction.custom_patterns = ['ZZSECRET[0-9]+'] })
    cwdGone()
    const result = await postFetchHandler(postEvent(page, sessionId))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(isFenced(result.updatedOutput)).toBe(true)
    expect(result.updatedOutput).not.toContain(SECRET)
    expect(result.updatedOutput).toContain('[REDACTED:')
  })
})
