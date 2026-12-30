// Provenance: HAND-DERIVED. The preflight and the deferral check are stubbed with the values the real ones return on a machine whose fetch goes around its proxy (embed_preflight.ts foregroundDownloadDeferred); searchSemantic is a spy, because the question is only whether the channel calls it.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as PreflightModule from '../src/embed_preflight.js'
import type * as SemanticQueryModule from '../src/semantic_query.js'

const searchSemanticSpy = vi.fn(async () => [])
const state = { deferred: true, held: false }

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return { ...actual, searchSemantic: (...args: unknown[]) => (searchSemanticSpy as (...a: unknown[]) => unknown)(...args) }
})

vi.mock('../src/embed_preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PreflightModule>()
  return {
    ...actual,
    checkSemanticReadiness: async () => ({ status: 'ready', summary: 'ready' }),
    foregroundDownloadDeferred: () => state.deferred,
    modelDownloadHeld: () => state.held,
  }
})

const { executeParallelSearch } = await import('../src/search/parallel_search.js')

describe('search leaves a deferred model download to the worker', () => {
  beforeEach(() => {
    searchSemanticSpy.mockClear()
    state.deferred = true
    state.held = false
  })

  it('does not search on meaning, and names the deferred download as the cause of the degraded channel', async () => {
    const summary = await executeParallelSearch({ query: 'zebracrossing handler', limit: 5, channels: ['semantic'] })
    expect(searchSemanticSpy).not.toHaveBeenCalled()
    expect(summary.degradedChannels).toHaveLength(1)
    const reason = summary.degradedChannels?.[0]?.reason ?? ''
    expect(summary.degradedChannels?.[0]?.channel).toBe('semantic')
    expect(reason).toContain('background worker')
    expect(reason).toContain('token-goat')
  })

  it('names the hold instead when the download is held by offline mode or a recent failure', async () => {
    state.held = true
    const summary = await executeParallelSearch({ query: 'zebracrossing handler', limit: 5, channels: ['semantic'] })
    expect(searchSemanticSpy).not.toHaveBeenCalled()
    expect(summary.degradedChannels?.[0]?.reason).toContain('on hold')
  })

  it('still searches on meaning when no download is deferred', async () => {
    state.deferred = false
    await executeParallelSearch({ query: 'zebracrossing handler', limit: 5, channels: ['semantic'] })
    expect(searchSemanticSpy).toHaveBeenCalledTimes(1)
  })
})
