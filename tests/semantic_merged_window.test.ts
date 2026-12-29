// Provenance: HAND-DERIVED. The chunk ranges and the line the query names are computed here from the rows below, independently of mergeNearbyHits and refineSemanticWindow; the mocked searchSemantic stands in for the vector search, which needs the embedding model.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as SemanticQueryModule from '../src/semantic_query.js'
import type { SearchHit } from '../src/embeddings.js'
import { mergeNearbyHits } from '../src/semantic_merge.js'

const searchSemanticMock = vi.fn()

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return {
    ...actual,
    searchSemantic: (...args: Parameters<typeof actual.searchSemantic>) => searchSemanticMock(...args),
  }
})

const { run } = await import('../src/cli.js')

/** `count` lines starting at `start`, each `filler <n>` except line `special`, which carries `text`. */
function chunkText(start: number, count: number, special: number | null, text: string): string {
  return Array.from({ length: count }, (_, i) => (start + i === special ? text : `filler ${start + i}`)).join('\n')
}

const BEST = { filePath: 'src/auth.ts', startLine: 40, endLine: 60, kind: 'window', distance: 0.1, text: chunkText(40, 21, 45, 'zebracrossing handler') } satisfies SearchHit
const NEIGHBOUR = { filePath: 'src/auth.ts', startLine: 10, endLine: 30, kind: 'window', distance: 0.3, text: chunkText(10, 21, null, '') } satisfies SearchHit

async function runCli(argv: string[]): Promise<{ code: number | string | undefined; stdout: string }> {
  const prev = process.exitCode
  process.exitCode = 0
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk))
    return true
  })
  try {
    await run(['node', 'token-goat', ...argv])
    return { code: process.exitCode, stdout: chunks.join('') }
  } finally {
    spy.mockRestore()
    process.exitCode = prev
  }
}

describe('a merged semantic hit names the lines its preview came from', () => {
  let prevEmbedEnv: string | undefined

  beforeEach(() => {
    prevEmbedEnv = process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = 'true'
    searchSemanticMock.mockReset()
    searchSemanticMock.mockResolvedValue([{ ...NEIGHBOUR }, { ...BEST }])
  })

  afterEach(() => {
    if (prevEmbedEnv === undefined) delete process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED']
    else process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = prevEmbedEnv
  })

  it('--json windowStartLine and windowEndLine point at the best chunk, not the group start', async () => {
    const { code, stdout } = await runCli(['semantic', 'zebracrossing handler', '--json'])
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout) as { items: Array<{ startLine: number; endLine: number; windowStartLine: number; windowEndLine: number; preview: string }> }
    expect(parsed.items).toHaveLength(1)
    const item = parsed.items[0]!
    expect([item.startLine, item.endLine]).toEqual([10, 60])
    expect([item.windowStartLine, item.windowEndLine]).toEqual([43, 45])
    expect(item.preview).toContain('zebracrossing handler')
  })

  it('mergeNearbyHits keeps the best chunk start line on the merged hit and a lone hit carries none', () => {
    const [merged] = mergeNearbyHits([{ ...NEIGHBOUR }, { ...BEST }])
    expect(merged?.bestChunk?.startLine).toBe(40)
    expect(merged?.bestChunk?.text).toBe(BEST.text)
    const [lone] = mergeNearbyHits([{ ...BEST }, { ...BEST, filePath: 'src/other.ts' }])
    expect(lone && 'bestChunk' in lone).toBe(false)
  })
})
