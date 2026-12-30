/** `search` with a one-word query names the indexed files of that name before the rows. Provenance: HAND-DERIVED. The fixture project is written for the rule (a query that is a file's stem, with the word also in the text of other files), and each file is indexed through the production indexFileSync, never hand-inserted rows. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { runParallelSearch } from '../src/search/search_cli.js'

let root: string

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-filename-')))
  const files: Record<string, string> = {
    'src/checkout.ts': 'export function placeOrder(): number {\n  return 1\n}\n',
    'src/other/checkout.ts': 'export function placeLater(): number {\n  return 2\n}\n',
    'src/cart.ts': '// the checkout flow starts here\nexport function openCart(): number {\n  return 3\n}\n',
  }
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

const CHANNELS = ['symbol', 'text'] as const

describe('search names the files called like a one-word query', () => {
  it('prints the paths before the rows', async () => {
    const { text, code } = await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root })
    expect(code).toBe(0)
    const first = text.split('\n')[0] ?? ''
    expect(first).toContain(normalizePath(path.join(root, 'src/checkout.ts')))
    expect(first).toContain(normalizePath(path.join(root, 'src/other/checkout.ts')))
    expect(text).toContain('src/cart.ts')
  })

  it('adds the same paths to --json without changing the existing fields', async () => {
    const { text } = await runParallelSearch({ query: 'checkout', channels: CHANNELS, projectRoot: root, json: true })
    const parsed = JSON.parse(text) as { fileNames?: string[]; results: unknown[]; totalHits: number }
    expect(parsed.fileNames).toEqual([normalizePath(path.join(root, 'src/checkout.ts')), normalizePath(path.join(root, 'src/other/checkout.ts'))].sort())
    expect(Array.isArray(parsed.results)).toBe(true)
    expect(typeof parsed.totalHits).toBe('number')
  })

  it('prints no line when no file has that name', async () => {
    const { text } = await runParallelSearch({ query: 'openCart', channels: CHANNELS, projectRoot: root })
    expect(text).not.toContain('files named')
    const json = JSON.parse((await runParallelSearch({ query: 'openCart', channels: CHANNELS, projectRoot: root, json: true })).text) as Record<string, unknown>
    expect('fileNames' in json).toBe(false)
  })

  it('prints no line for a query of several words', async () => {
    const { text } = await runParallelSearch({ query: 'checkout flow', channels: CHANNELS, projectRoot: root })
    expect(text).not.toContain('files named')
  })
})
