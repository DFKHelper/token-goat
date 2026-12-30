/** A several-word text search that finds no phrase falls back to the files holding every word, best line first, and says so. Provenance: HAND-DERIVED. Each fixture is written for its rule and indexed through the production indexFileSync; the query words are chosen so that no file holds them as one phrase. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { searchTextChannel } from '../src/search/parallel_search.js'
import { runParallelSearch } from '../src/search/search_cli.js'

const redactCalls = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/fence_cap.js', async (importOriginal) => {
  const real = await importOriginal<{ redactReadText: (text: string) => string }>()
  return {
    ...real,
    redactReadText: (text: string) => {
      redactCalls.count++
      return real.redactReadText(text)
    },
  }
})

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
  redactCalls.count = 0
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

type CacheEntry = { content: string; size: number; mtimeMs: number }

// Provenance: HAND-DERIVED. A Map whose set runs right after the scan read a file, so the file changes between the scan and the preview.
class AfterScanCache extends Map<string, CacheEntry> {
  constructor(private readonly victim: string, private readonly act: (file: string) => void) {
    super()
  }
  override set(key: string, value: CacheEntry): this {
    super.set(key, value)
    if (key.endsWith(this.victim)) this.act(key)
    return this
  }
}

describe('redaction work of a words-apart search', () => {
  // Provenance: HAND-DERIVED. Counts calls to redactReadText, one per file redacted whole, never time.
  it('redacts no words-apart file when another file holds the whole phrase', async () => {
    const files: Record<string, string> = { 'phrase.txt': 'the zebra quartz line\n' }
    for (let i = 0; i < 30; i++) files[`apart${i}.txt`] = `zebra number ${i}\nquartz number ${i}\n`
    build(files)
    redactCalls.count = 0
    const hits = (await searchTextChannel('zebra quartz', 5, root)).hits
    expect(hits.map((h) => path.basename(h.filePath))).toEqual(['phrase.txt'])
    expect(redactCalls.count).toBe(1)
  })

  it('redacts about as many words-apart files as the page needs, not all 200', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 200; i++) files[`apart${i}.txt`] = `zebra number ${i}\nquartz number ${i}\n`
    build(files)
    redactCalls.count = 0
    const hits = (await searchTextChannel('zebra quartz', 5, root)).hits
    expect(hits).toHaveLength(5)
    expect(redactCalls.count).toBeLessThanOrEqual(5)
  })

  it('shows no line that no longer holds a query word when a file changed after the scan', async () => {
    build({ 'moved.txt': 'zebra on one line\nquartz on another\n', 'steady.txt': 'zebra first\nquartz second\n' })
    const cache = new AfterScanCache('moved.txt', (file) => fs.writeFileSync(file, 'nothing here now\nstill nothing\n'))
    const out = await searchTextChannel('zebra quartz', 10, root, cache)
    const names = out.hits.map((h) => path.basename(h.filePath))
    expect(names).not.toContain('moved.txt')
    expect(names).toContain('steady.txt')
    for (const h of out.hits) expect(h.preview).toMatch(/zebra|quartz/)
  })

  it('does not throw and drops the file when it vanished after the scan', async () => {
    build({ 'gone.txt': 'zebra on one line\nquartz on another\n', 'steady.txt': 'zebra first\nquartz second\n' })
    const cache = new AfterScanCache('gone.txt', (file) => fs.rmSync(file))
    const out = await searchTextChannel('zebra quartz', 10, root, cache)
    expect(out.hits.map((h) => path.basename(h.filePath))).toEqual(['steady.txt', 'steady.txt'])
  })
})
