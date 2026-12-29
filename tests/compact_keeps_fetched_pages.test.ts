// A page fetched before a compaction stays listed in the recovery text (resume packet and manifest), while a repeat fetch is refused only for a page fetched in the current epoch. Provenance: FORMAT-DERIVED from src/hooks_fetch.ts::postFetchHandler (the post hook records the fetch) and src/session.ts::markCompacted; every state change goes through those functions and saveSessionState, never a hand-written session file, except the one row that strips the new field to stand for a file an older version wrote.
import fs from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { tokenGoatHome } from '../src/disk_cache.js'
import { postFetchHandler, preFetchHandler } from '../src/hooks_fetch.js'
import type { HookEvent } from '../src/hook_registry.js'
import { buildManifest } from '../src/manifest.js'
import { clearModuleCaches } from '../src/reset.js'
import { buildResumePacket } from '../src/resume.js'
import { getWebFetchCacheId, markCompacted } from '../src/session.js'
import { loadSessionState, saveSessionState, sessionFileStem, SESSIONS_SUBDIR } from '../src/session_store.js'

const SID = 'fetch-epoch-w484'
const url = 'https://example.com/kept-across-compaction'
const prompt = 'summarise the page'
const body = 'q'.repeat(2000)

const ev = (eventName: HookEvent['eventName'], raw: Record<string, unknown> = {}): HookEvent => ({
  eventName,
  toolName: 'WebFetch',
  toolInput: { url, prompt },
  sessionId: SID,
  agentId: undefined,
  raw,
})
const fetchOnce = () => postFetchHandler(ev('post_tool_use', { tool_response: body }))
const repeat = () => preFetchHandler(ev('pre_tool_use')).hookType
const stateFile = () => path.join(tokenGoatHome(), SESSIONS_SUBDIR, sessionFileStem(SID) + '.json')
const cacheId = (): string => {
  const id = getWebFetchCacheId(url, prompt)
  if (id === null) throw new Error('the fetch was not recorded')
  return id
}

beforeEach(() => clearModuleCaches())
afterEach(() => {
  fs.rmSync(stateFile(), { force: true })
  clearModuleCaches()
})

describe('a fetched page survives a compaction in the recovery text', () => {
  it('lists the page and its recall id in the resume packet after fetch, save, compact, save', async () => {
    await fetchOnce()
    const id = cacheId()
    saveSessionState(SID)
    markCompacted(Date.now() + 1000)
    saveSessionState(SID)
    const packet = (await buildResumePacket(SID)) ?? ''
    expect(packet).toContain('## Web pages fetched')
    expect(packet).toContain(url)
    expect(packet).toContain(id)
  })

  it('lists the page in the manifest after the compaction, also when the state is read back from disk', async () => {
    await fetchOnce()
    const id = cacheId()
    saveSessionState(SID)
    markCompacted(Date.now() + 1000)
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    const manifest = buildManifest(SID)
    expect(manifest).toContain(url)
    expect(manifest).toContain(id)
  })

  it('still lists the page in the second manifest after two compactions in a row', async () => {
    await fetchOnce()
    const id = cacheId()
    saveSessionState(SID)
    markCompacted(Date.now() + 1000)
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    markCompacted(Date.now() + 2000)
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    const manifest = buildManifest(SID)
    expect(manifest).toContain(url)
    expect(manifest).toContain(id)
    const packet = (await buildResumePacket(SID)) ?? ''
    expect(packet).toContain(id)
  })
})

describe('a repeat fetch is refused only for a page fetched in the current epoch', () => {
  it('refuses a repeat before a compaction', async () => {
    await fetchOnce()
    expect(repeat()).toBe('deny')
  })

  it('allows the same page and prompt after a compaction, saved and read back', async () => {
    await fetchOnce()
    saveSessionState(SID)
    markCompacted(Date.now() + 1000)
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    expect(repeat()).toBe('pass')
  })

  it('refuses a repeat again once the page was fetched anew in the new epoch', async () => {
    await fetchOnce()
    saveSessionState(SID)
    markCompacted(Date.now() + 1000)
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    await fetchOnce()
    saveSessionState(SID)
    clearModuleCaches()
    loadSessionState(SID)
    expect(repeat()).toBe('deny')
  })

  it('reads a session file written without the new record and refuses its current fetch', async () => {
    await fetchOnce()
    saveSessionState(SID)
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf-8')) as Record<string, unknown>
    delete parsed['earlierWebFetches']
    fs.writeFileSync(stateFile(), JSON.stringify(parsed))
    clearModuleCaches()
    loadSessionState(SID)
    expect(repeat()).toBe('deny')
    expect(buildManifest(SID)).toContain(url)
  })
})
