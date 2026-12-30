/** A search of several words does not retry a near name that is only one of them. Provenance: HAND-DERIVED. The names follow rankSimilarNames in src/read_suggest.ts (a name of three letters or more that sits inside the query counts as near, and a name within the two-edit budget of the query does too); each test shows what nearSymbolNames returns before it asserts what the retry does. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { nearSymbolNames } from '../src/read_suggest.js'
import { searchWithNearRetry } from '../src/search/search_cli.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-near-words-')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  fs.writeFileSync(path.join(root, 'flow.ts'), 'export function opencartflow(): number {\n  return 2\n}\n')
  indexFileSync(path.join(root, 'flow.ts'), globalDbPath())
})

function addCart(): void {
  fs.writeFileSync(path.join(root, 'cart.ts'), 'export function cart(): number {\n  return 1\n}\n')
  indexFileSync(path.join(root, 'cart.ts'), globalDbPath())
}

afterEach(() => {
  closeAllDbs()
  cwdSpy.mockRestore()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('a near name that is one word of a several-word query is no retry', () => {
  it('does not answer "zzqv cart qqwx" with the symbol cart', async () => {
    addCart()
    const near = nearSymbolNames('zzqv cart qqwx', root)
    expect(near.skipped ? [] : near.candidates).toContain('cart')
    const out = await searchWithNearRetry({ query: 'zzqv cart qqwx', channels: ['text'] })
    expect(out.answeredFrom).toBeNull()
    expect(out.retries).toBe(0)
    expect(out.summary.totalHits).toBe(0)
  })

  it('still retries a name that joins every word of the query', async () => {
    const near = nearSymbolNames('open cart flow', root)
    expect(near.skipped ? [] : near.candidates).toContain('opencartflow')
    const out = await searchWithNearRetry({ query: 'open cart flow', channels: ['symbol'] })
    expect(out.answeredFrom).toBe('open cart flow')
    expect(out.summary.query).toBe('opencartflow')
    expect(out.summary.results.map((r) => r.name)).toContain('opencartflow')
  })

  it('still retries a near name for a query of one word', async () => {
    addCart()
    const out = await searchWithNearRetry({ query: 'cartt', channels: ['symbol'] })
    expect(out.answeredFrom).toBe('cartt')
    expect(out.summary.query).toBe('cart')
  })
})
