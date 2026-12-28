// A query whose database search throws answers in plain text; `semantic "a" "b" --json` must keep the other queries' answers and say which query failed.
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as SemanticQueryModule from '../src/semantic_query.js'
import type * as IndexReaderModule from '../src/index_reader.js'

const searchSemanticMock = vi.fn()
const searchSymbolsFtsMock = vi.fn()

vi.mock('../src/semantic_query.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SemanticQueryModule>()
  return { ...actual, searchSemantic: (...args: Parameters<typeof actual.searchSemantic>) => searchSemanticMock(...args) }
})

vi.mock('../src/index_reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof IndexReaderModule>()
  return { ...actual, searchSymbolsFts: (...args: Parameters<typeof actual.searchSymbolsFts>) => searchSymbolsFtsMock(...args) }
})

const { runSemanticMulti } = await import('../src/read_semantic.js')

describe('semantic with several queries and --json when one query fails', () => {
  let root: string

  beforeEach(() => {
    vi.clearAllMocks()
    searchSemanticMock.mockResolvedValue([])
    root = mkdtempSync(join(tmpdir(), 'tg-sem-multi-fail-'))
  })

  it('keeps the answers of the queries that worked and names the one that failed', async () => {
    searchSymbolsFtsMock.mockImplementation((query: string) => {
      if (query === 'bad') throw new Error('database disk image is malformed')
      return [{ filePath: join(root, 'src', 'a.ts'), name: 'fnOnly', kind: 'function', lineStart: 1, lineEnd: 3, body: 'x' }]
    })
    const { text, code } = await runSemanticMulti(['good', 'bad', 'also good'], { projectRoot: root, json: true })
    const entries = JSON.parse(text) as Array<{ query: string; error?: string }>
    expect(entries.map((e) => e.query)).toEqual(['good', 'bad', 'also good'])
    expect(entries[0]?.error).toBeUndefined()
    expect(entries[1]?.error).toContain('database disk image is malformed')
    expect(entries[2]?.error).toBeUndefined()
    expect(code).toBe(0)
  })

  it('exits 1 when every query failed, still as JSON', async () => {
    searchSymbolsFtsMock.mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    const { text, code } = await runSemanticMulti(['a', 'b'], { projectRoot: root, json: true })
    const entries = JSON.parse(text) as Array<{ query: string; error?: string }>
    expect(entries).toHaveLength(2)
    expect(entries.every((e) => e.error !== undefined)).toBe(true)
    expect(code).toBe(1)
  })
})
