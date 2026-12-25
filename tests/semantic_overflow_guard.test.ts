// Regression guard: runSemantic (src/read_semantic.ts) returned `blocks.join('\n\n')` directly with no guardText(...) wrapping, unlike symbol/read/section/skeleton/outline, which all route their final text output through guardText/emitGuarded (see the "overflow guard applies to symbol/refs/skeleton/outline (#5)" suite in tests/read_commands.test.ts, whose pattern this mirrors). A large `semantic` result set could therefore blow past config.overflow_guard.max_tokens with no truncation marker, unlike every other surgical-read command.
//
// searchSemantic itself needs a real sqlite-vec-backed DB plus the embedding model to exercise end-to-end (expensive to fixture), so this test mocks searchSemantic to return a large candidate set while using the real runSemantic/guardText/mergeNearbyHits — exercising the actual overflow-guard wiring, not an isolated unit test of guardText alone.
import { describe, expect, it, vi, beforeEach } from 'vitest'

import type * as SemanticQueryModule from '../src/semantic_query.js'
import type { SearchHit } from '../src/embeddings.js'
import { loadConfig } from '../src/config.js'
import { resolveProjectRoot } from '../src/project.js'

vi.mock('../src/config.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), loadConfig: vi.fn() }))

const searchSemanticMock = vi.fn()

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return {
    ...actual,
    searchSemantic: (...args: Parameters<typeof actual.searchSemantic>) => searchSemanticMock(...args),
  }
})

const { runSemantic } = await import('../src/read_semantic.js')

const mockLoadConfig = vi.mocked(loadConfig)

function hit(filePath: string, startLine: number, endLine: number, distance: number, text: string): SearchHit {
  return { filePath, startLine, endLine, kind: 'window', distance, text }
}

describe('semantic command output is capped by the overflow guard (#5 follow-up)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLoadConfig.mockReturnValue({
      redaction: { custom_patterns: [], strict: false }, overflow_guard: { enabled: true, max_tokens: 20 },
      // The shipped default, carried here because runSemantic reads it on every call with hits: a stub that omits a key the real config always has does not stand in for the config, it stands in for a config that cannot exist, and the difference surfaces as a TypeError in whatever this file was meant to be testing instead. 1.2 keeps the seeded hits, which is what leaves the overflow guard as the thing under test.
      semantic: { max_distance: 1.2 },
      // The shipped default too: runSemantic reads it on every call, to decide whether a caller-named root is out of reach.
      indexing: { cross_project_symbols: true },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
  })

  it('caps runSemantic output when the real embedding-search path returns a large hit set', async () => {
    // Hits far enough apart (500-line gaps) that mergeNearbyHits never merges them, so the rendered block count -- and the resulting text size -- stays large.
    const bigText = 'x'.repeat(500)
    const hits: SearchHit[] = Array.from({ length: 50 }, (_, i) =>
      hit('big.ts', i * 500 + 1, i * 500 + 10, i * 0.001, bigText),
    )
    searchSemanticMock.mockResolvedValue(hits)

    const { text, code } = await runSemantic('big query', { limit: 50 })

    expect(code).toBe(0)
    expect(text).toContain('output capped at ~20 tokens')
    expect(text).not.toContain('x'.repeat(500))
  })

  it('uses a semantic-tailored remediation hint, not the symbol command\'s "file.py::Class.method" hint (regression: guardText was called with the wrong command label)', async () => {
    const bigText = 'x'.repeat(500)
    const hits: SearchHit[] = Array.from({ length: 50 }, (_, i) =>
      hit('big.ts', i * 500 + 1, i * 500 + 10, i * 0.001, bigText),
    )
    searchSemanticMock.mockResolvedValue(hits)

    const { text } = await runSemantic('big query', { limit: 50 })

    expect(text).not.toContain('file.py::Class.method')
    expect(text).toContain('--limit')
  })
})

describe('semantic command scopes searchSemantic to the current project (regression: cross-project leakage)', () => {
  // global.db is a single machine-wide index shared across every project ever indexed (constants.ts). runSemantic used to call searchSemantic with no project-root argument at all, so results silently mixed in chunks from unrelated projects sharing the same index.
  it('passes the resolved project root (not the raw cwd) as the rootDir (6th) argument to searchSemantic', async () => {
    // Regression: the default fell back to the raw `process.cwd()` instead of resolving it up to the actual project root, so running from a subdirectory scoped searches to that subtree only. `resolveProjectRoot` (already used for this exact default elsewhere in other read commands, e.g. runFind in read_inspect.ts and runChanged in read_git.ts) is the correct resolution.
    searchSemanticMock.mockResolvedValue([])

    await runSemantic('any query', {})

    const call = searchSemanticMock.mock.calls[0]
    expect(call?.[5]).toBe(resolveProjectRoot({ project: process.cwd() }))
  })
})
