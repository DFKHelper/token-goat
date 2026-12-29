/** A deny pattern is judged against the address the request is sent to, not only the text the model wrote: user name and password, a fragment (never sent) and http versus https all name the same page under another spelling. The allow list is not widened by any of them. Payload provenance: the Claude Code row is FORMAT-DERIVED from the WebFetch tool_input `url` key hooks_fetch.ts reads; the Copilot CLI row feeds the shim's `web_fetch` tool name through normalizePayload (HAND-DERIVED from COPILOT_CLI_TOOL_NAME_MAP in src/hooks_cli.ts). */
import { unlinkSync } from 'node:fs'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => testConfigPath }
})

const testConfigPath = tempConfigPath('tg-webfetch-sent-address-test.toml')

import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { preFetchHandler } from '../src/hooks_fetch.js'
import { normalizePayload } from '../src/hooks_cli.js'
import type { HookEvent } from '../src/hook_registry.js'
import { clearModuleCaches } from '../src/reset.js'
import { matchesAllowPattern, matchesDenyPattern } from '../src/url_policy.js'

type Payload = 'claude' | 'copilot'

function eventFor(payload: Payload, url: string): HookEvent {
  if (payload === 'claude') {
    return { eventName: 'pre_tool_use', toolName: 'WebFetch', toolInput: { url }, sessionId: 'sent-address', agentId: undefined, raw: {} }
  }
  const normalized = normalizePayload({ tool_name: 'web_fetch', tool_input: { url } }, 'copilot_cli')
  return {
    eventName: 'pre_tool_use',
    toolName: normalized['tool_name'] as string,
    toolInput: normalized['tool_input'] as Record<string, unknown>,
    sessionId: 'sent-address',
    agentId: undefined,
    raw: {},
  }
}

function configure(lists: { allow?: string[]; deny?: string[] }): void {
  const cfg = defaultConfig()
  cfg.webfetch.allow = lists.allow ?? []
  cfg.webfetch.deny = lists.deny ?? []
  saveConfig(cfg)
  invalidateConfigCache()
}

afterEach(() => {
  clearModuleCaches()
  invalidateConfigCache()
  try {
    unlinkSync(testConfigPath)
  } catch {
    // ok: the file may not exist
  }
})

const EXACT_DENY = ['https://example.com/private/y']
const FOLDER_DENY = ['https://example.com/private/*']

const DENIED: ReadonlyArray<readonly [string, string, string[]]> = [
  ['user name', 'https://x@example.com/private/y', FOLDER_DENY],
  ['user name and password', 'https://user:secret@example.com/private/y', FOLDER_DENY],
  ['user name against an exact pattern', 'https://x@example.com/private/y', EXACT_DENY],
  ['user name and password against an exact pattern', 'https://user:secret@example.com/private/y', EXACT_DENY],
  ['a fragment against an exact pattern', 'https://example.com/private/y#top', EXACT_DENY],
  ['user name, port and fragment together', 'https://x@EXAMPLE.com.:443/private/y#top', EXACT_DENY],
  ['the other scheme', 'http://example.com/private/y', EXACT_DENY],
  ['the other scheme with user name', 'http://x@example.com/private/y', FOLDER_DENY],
  ['the other scheme on its default port', 'http://example.com:80/private/y', EXACT_DENY],
  ['the pattern naming http while the URL is https', 'https://example.com/private/y', ['http://example.com/private/y']],
  ['the default port spelled out', 'https://example.com:443/private/y', EXACT_DENY],
  ['an upper-case host', 'https://EXAMPLE.COM/private/y', EXACT_DENY],
  ['a trailing dot on the host', 'https://example.com./private/y', EXACT_DENY],
]

describe.each<Payload>(['claude', 'copilot'])('deny on the sent address, %s payload', (payload) => {
  it.each(DENIED)('refuses %s', (_name, url, deny) => {
    configure({ deny })
    const result = preFetchHandler(eventFor(payload, url))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('webfetch.deny')
  })

  it.each([
    ['a sibling folder', 'https://example.com/public/y', FOLDER_DENY],
    ['a sibling folder with user name', 'https://x@example.com/public/y', FOLDER_DENY],
    ['the denied path only in the fragment', 'https://example.com/public/y#/private/y', FOLDER_DENY],
    ['another host', 'https://other.example/private/y', FOLDER_DENY],
    ['a non-default port', 'https://example.com:8443/private/y', EXACT_DENY],
    ['another host holding the denied host as user name', 'https://example.com@other.example/private/y', EXACT_DENY],
  ])('still passes %s', (_name, url, deny) => {
    configure({ deny })
    expect(preFetchHandler(eventFor(payload, url)).hookType).toBe('pass')
  })

  it('does not widen the allow list: the same spellings stay refused', () => {
    configure({ allow: ['https://example.com/private/y'] })
    for (const url of ['https://x@example.com/private/y', 'https://example.com/private/y#top', 'http://example.com/private/y']) {
      expect(preFetchHandler(eventFor(payload, url)).hookType, url).toBe('deny')
    }
    expect(preFetchHandler(eventFor(payload, 'https://example.com/private/y')).hookType).toBe('pass')
  })
})

describe('allow matching is exactly as wide as before', () => {
  it.each(['https://x@example.com/private/y', 'https://user:secret@example.com/private/y', 'https://example.com/private/y#top', 'http://example.com/private/y'])(
    'refuses %s under an exact allow pattern',
    (url) => {
      expect(matchesAllowPattern(url, ['https://example.com/private/y'])).toBe(false)
    },
  )

  it('keeps a deny-only spelling out of the allow list even when it would deny', () => {
    const url = 'https://x@example.com/private/y'
    expect(matchesDenyPattern(url, ['https://example.com/private/y'])).toBe(true)
    expect(matchesAllowPattern(url, ['https://example.com/private/y'])).toBe(false)
  })
})
