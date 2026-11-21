// Provenance: HAND-DERIVED. The page and the seeded key are composed here, independently of the code under test (the key is the AWS example shape the redactor's own tests use). The failure is injected by a mock of config.js whose loadConfig throws, the way process.cwd() throws ENOENT inside it when the working directory was deleted (see resolveConfigProjectRoot in src/config_project.ts); defaultConfig is kept real.
import * as fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'
import { isFenced } from './helpers/unfence.js'

const _testConfigPath = tempConfigPath('tg-hooks-fetch-config-throws-config.toml')
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath }
})

import type { HookEvent } from '../src/hook_registry.js'
import { invalidateConfigCache } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'

const AWS_KEY = 'AKIAABCDEFGHIJKLMNOP'

// Past the 1024-byte floor of the caching path, so the store and the compression gate are both reached.
const LONG_PAGE = `<html><body><p>Deploy config: aws_access_key=${AWS_KEY} and the notes that follow.</p>${'<p>filler line of text</p>'.repeat(80)}</body></html>`
const SHORT_PAGE = `Deploy config: aws_access_key=${AWS_KEY}`

function fetchEvent(body: string, sessionId: string): HookEvent {
  return {
    eventName: 'post_tool_use',
    toolName: 'WebFetch',
    toolInput: { url: 'https://example.com/deploy-notes' },
    sessionId,
    agentId: undefined,
    raw: { tool_response: body },
  }
}

function breakLoadConfig(): void {
  vi.doMock('../src/config.js', async (importOriginal) => {
    const original = await importOriginal<Record<string, unknown>>()
    return {
      ...original,
      loadConfig: () => {
        throw new Error('ENOENT: process.cwd() failed, the working directory is gone')
      },
    }
  })
}

beforeEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
  vi.resetModules()
})

afterEach(() => {
  vi.doUnmock('../src/config.js')
  vi.resetModules()
  clearModuleCaches()
  invalidateConfigCache()
  try {
    fs.unlinkSync(_testConfigPath)
  } catch {
    // no config file written
  }
})

describe('postFetchHandler when loadConfig throws', () => {
  it('control: with the config readable, a long page is fenced and redacted', async () => {
    const { postFetchHandler } = await import('../src/hooks_fetch.js')
    const result = await postFetchHandler(fetchEvent(LONG_PAGE, 'fetch-config-control'))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(isFenced(result.updatedOutput)).toBe(true)
    expect(result.updatedOutput).not.toContain(AWS_KEY)
  })

  it.each([
    ['a long page with a session', LONG_PAGE, 'fetch-config-long'],
    ['a short page with a session', SHORT_PAGE, 'fetch-config-short'],
    ['a short page with no session', SHORT_PAGE, ''],
  ])('still fences and redacts %s', async (_label, page, sessionId) => {
    breakLoadConfig()
    const { postFetchHandler } = await import('../src/hooks_fetch.js')
    const { loadConfig } = await import('../src/config.js')
    // The mock took effect: the config really is unreadable in this module graph.
    expect(() => loadConfig()).toThrow('working directory is gone')
    const result = await postFetchHandler(fetchEvent(page, sessionId))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') throw new Error('unreachable')
    expect(isFenced(result.updatedOutput)).toBe(true)
    expect(result.updatedOutput).not.toContain(AWS_KEY)
    expect(result.updatedOutput).toContain('[REDACTED:aws_access_key]')
  })
})

describe('preFetchHandler when loadConfig throws', () => {
  it('denies the call and names the config failure instead of passing it unjudged', async () => {
    breakLoadConfig()
    const { preFetchHandler } = await import('../src/hooks_fetch.js')
    const result = preFetchHandler({
      eventName: 'pre_tool_use',
      toolName: 'WebFetch',
      toolInput: { url: 'https://example.com/deploy-notes' },
      sessionId: 'fetch-config-pre',
      agentId: undefined,
      raw: {},
    })
    expect(result.hookType).toBe('deny')
    if (result.hookType !== 'deny') throw new Error('unreachable')
    expect(result.message).toContain('config could not be read')
    expect(result.message).toContain('working directory is gone')
  })
})
