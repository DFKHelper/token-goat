/** A line held by many files is one row with the true count of copies, and the copies do not use up the page. Provenance: HAND-DERIVED. The fixture is written for the rule (thirty files holding one line, a few other files holding distinct lines), each file indexed through the production indexFileSync. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { runParallelSearch } from '../src/search/search_cli.js'

const SHARED = 'const sharedNeedle = loadVendorTable(7)'
const COPIES = 30
const MEMORY_BOUND = 20

let root: string

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-copies-')))
  const files: Record<string, string> = {}
  for (let i = 0; i < COPIES; i++) files[`vendor/v${String(i).padStart(2, '0')}.ts`] = `${SHARED}\n`
  files['src/one.ts'] = '// sharedNeedle first distinct line\n'
  files['src/two.ts'] = '// sharedNeedle second distinct line\n'
  files['src/three.ts'] = '// sharedNeedle third distinct line\n'
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    indexFileSync(normalizePath(p))
  }
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  clearModuleCaches()
})

interface Row {
  preview: string
  copyPaths?: string[]
  copyCount?: number
}

async function rows(limit: number): Promise<Row[]> {
  const { text } = await runParallelSearch({ query: 'sharedNeedle', channels: ['text'], projectRoot: root, json: true, limit })
  return (JSON.parse(text) as { results: Row[] }).results
}

describe('search text rows fold copies before the page is full', () => {
  it('counts every copy of a line held by thirty files', async () => {
    const found = await rows(4)
    const shared = found.filter((r) => r.preview.includes('loadVendorTable'))
    expect(shared).toHaveLength(1)
    expect(shared[0]?.preview).toBe(`${SHARED} (+${COPIES - 1} copies)`)
    expect(shared[0]?.copyCount).toBe(COPIES - 1)
  })

  it('caps the copy path list and keeps the full count beside it', async () => {
    const shared = (await rows(4)).find((r) => r.preview.includes('loadVendorTable'))
    expect(shared?.copyPaths?.length).toBeLessThanOrEqual(MEMORY_BOUND)
    expect(shared?.copyCount).toBe(COPIES - 1)
  })

  it('fills the page with different lines instead of copies, and the row limit still bounds it', async () => {
    const found = await rows(4)
    expect(found).toHaveLength(4)
    expect(found.filter((r) => !r.preview.includes('loadVendorTable'))).toHaveLength(3)
    expect(await rows(2)).toHaveLength(2)
  })
})
