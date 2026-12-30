/** A several-word text search that finds no phrase falls back to the files holding every word, best line first, and says so. Provenance: HAND-DERIVED. Each fixture is written for its rule and indexed through the production indexFileSync; the query words are chosen so that no file holds them as one phrase. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { searchTextChannel } from '../src/search/parallel_search.js'
import { runParallelSearch } from '../src/search/search_cli.js'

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
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-apart-')))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  clearModuleCaches()
})

describe('words that match apart from each other', () => {
  it('lists the files holding every word, the line with most words first, and names that in the heading', async () => {
    build({
      'only_one.txt': 'zebra crossing here\nnothing else\n',
      'spread.txt': 'zebra on the first line\nquartz on the second\n',
      'joined.txt': 'quartz sat beside the zebra\n',
    })
    const hits = (await searchTextChannel('zebra quartz', 10, root)).hits
    expect(hits.map((h) => path.basename(h.filePath))).toEqual(['joined.txt', 'spread.txt', 'spread.txt'])
    expect(hits[0]?.preview).toContain('quartz sat beside the zebra')
    const { text } = await runParallelSearch({ query: 'zebra quartz', channels: ['text'], projectRoot: root, json: false })
    expect(text).toContain('apart from each other')
  })

  it('still matches a phrase that exists as a phrase, without the apart note', async () => {
    build({ 'a.txt': 'the zebra quartz line\n', 'b.txt': 'zebra here\nquartz there\n' })
    const hits = (await searchTextChannel('zebra quartz', 10, root)).hits
    expect(hits.map((h) => path.basename(h.filePath))).toEqual(['a.txt'])
    const { text } = await runParallelSearch({ query: 'zebra quartz', channels: ['text'], projectRoot: root, json: false })
    expect(text).not.toContain('apart from each other')
  })

  it('names no file when no file holds every word', async () => {
    build({ 'a.txt': 'zebra only\n', 'b.txt': 'quartz only\n' })
    expect((await searchTextChannel('zebra quartz', 10, root)).hits).toEqual([])
  })
})
