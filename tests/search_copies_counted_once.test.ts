/** A copy of a line is counted and listed once per file, and a name with many equal definitions leaves room for the other rows. Provenance: HAND-DERIVED. Each fixture is written for its rule and indexed through the production indexFileSync; the fold cases are synthetic rows with the fields of src/search/types.ts FusedSearchResult. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { collapseIdenticalCopies } from '../src/search/rrf.js'
import { runParallelSearch } from '../src/search/search_cli.js'
import type { FusedSearchResult } from '../src/search/types.js'

let root: string

function build(files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    indexFileSync(normalizePath(p))
  }
}

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-copies-once-')))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  clearModuleCaches()
})

interface Row {
  name?: string
  preview: string
  filePath: string
  copyPaths?: string[]
  copyCount?: number
}

async function rows(query: string, channels: string[], limit: number): Promise<Row[]> {
  const { text } = await runParallelSearch({ query, channels: channels as never, projectRoot: root, json: true, limit })
  return (JSON.parse(text) as { results: Row[] }).results
}

describe('a file is one copy of a line however often it holds it', () => {
  it('counts a file holding the line in two rounds once, and lists its path once', async () => {
    const shared = 'const sharedNeedle = loadVendorTable(7)'
    build({
      'a.ts': `${shared}\n// sharedNeedle only in a, one\n// sharedNeedle only in a, two\n`,
      'b.ts': `${shared}\n${shared}\n`,
    })
    const row = (await rows('sharedNeedle', ['text'], 10)).find((r) => r.preview.includes('loadVendorTable'))
    expect(row?.preview.endsWith('(+1 copies)')).toBe(true)
    expect(row?.copyPaths).toEqual([normalizePath(path.join(root, 'b.ts'))])
  })

  it('adds no path to a row that its copy list already holds', () => {
    const row = (filePath: string, lineStart: number): FusedSearchResult => ({ filePath, name: 'render', kind: 'function', lineStart, lineEnd: lineStart, preview: 'draws the page', channels: ['symbol'], score: 1, channelHits: [] })
    const folded = collapseIdenticalCopies([row('/p/a.ts', 1), row('/p/b.ts', 1), row('/p/b.ts', 9)])
    expect(folded).toHaveLength(1)
    expect(folded[0]?.copyPaths).toEqual(['/p/b.ts'])
    expect(folded[0]?.preview).toBe('draws the page (+1 copies)')
  })
})

describe('a name with many equal definitions leaves room for the other rows', () => {
  it('shows the one other definition on a page of five, behind the folded copies', async () => {
    const files: Record<string, string> = { 'other/widget_extra.ts': 'export function widget_extra(): number {\n  return 2\n}\n' }
    for (let i = 0; i < 40; i++) files[`defs/w${String(i).padStart(2, '0')}.ts`] = 'export function widget(): number {\n  return 1\n}\n'
    build(files)
    // Calibration: with a page wide enough for every row, the other definition is found by this query at all.
    const wide = await rows('widget', ['symbol'], 100)
    expect(wide.some((r) => r.name === 'widget_extra')).toBe(true)
    const page = await rows('widget', ['symbol'], 5)
    expect(page.filter((r) => r.name === 'widget')).toHaveLength(1)
    expect(page.find((r) => r.name === 'widget')?.preview.endsWith('(+39 copies)')).toBe(true)
    expect(page.some((r) => r.name === 'widget_extra')).toBe(true)
    expect(page.length).toBeLessThanOrEqual(5)
  })
})
