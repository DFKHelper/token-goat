/** A one-word query lists the symbols spelled that word before the ones that only mention it, and among several such definitions the one outside a test file first. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { executeParallelSearch } from '../src/search/parallel_search.js'
import { isTestFile } from '../src/util.js'

const dirs: string[] = []

afterEach(() => {
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

// HAND-DERIVED: bm25 scores a short document higher than a long one for the same term count, so a one-line row that only calls getDb outranks the long definition of getDb; the project is built here and indexed by the real parser, and the order is read through the search command's own entry point.
const LONG_DEFINITION = `export function getDb(): number {\n${Array.from({ length: 40 }, (_, i) => `  const step${i} = ${i} + 1 // unrelated work`).join('\n')}\n  return 1\n}\n`

function project(files: Record<string, string>): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-exact-')))
  dirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
    indexFileSync(path.join(root, rel), globalDbPath())
  }
  return root
}

const mocks = (): Record<string, string> => Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`tests/mocks/m${i}.ts`, `export const m${i} = getDb\n`]))

async function symbolHits(root: string, query: string): Promise<{ name: string; file: string }[]> {
  const summary = await executeParallelSearch({ query, channels: ['symbol'], projectRoot: root, limit: 20 })
  return summary.results.map((h) => ({ name: h.name ?? '', file: path.relative(root, h.filePath).replace(/\\/g, '/') }))
}

describe('a one-word symbol search', () => {
  it('lists the definition of that name first, ahead of 25 one-line rows that mention it', async () => {
    const root = project({ 'src/db.ts': LONG_DEFINITION, ...mocks() })
    const hits = await symbolHits(root, 'getDb')
    expect(hits[0]).toEqual({ name: 'getDb', file: 'src/db.ts' })
  })

  it('lists a definition outside a test file before one inside, whatever the files are called', async () => {
    const root = project({ 'aaa/getdb_copy.ts': LONG_DEFINITION, 'tests/db.test.ts': 'export function getDb() { return 2 }\n', ...mocks() })
    const hits = await symbolHits(root, 'getDb')
    const exact = hits.filter((h) => h.name === 'getDb').map((h) => h.file)
    expect(exact).toEqual(['aaa/getdb_copy.ts', 'tests/db.test.ts'])
    expect(isTestFile(exact[1] ?? '')).toBe(true)
  })

  it('keeps the present order for a query of two words', async () => {
    const root = project({ 'src/db.ts': LONG_DEFINITION, 'src/other.ts': 'export function other() { return getDb() }\n' })
    const hits = await symbolHits(root, 'getDb other')
    expect(hits.map((h) => h.name)).toEqual(['other'])
  })
})
