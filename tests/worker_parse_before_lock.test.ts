// Provenance: HAND-DERIVED from the P32 B3/B7 finding (the worker parsed a file inside the write transaction; a document rewritten between its parse and its extraction was stored under the old hash).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as UtilModule from '../src/util.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { fingerprintContent } from '../src/fingerprint.js'
import { readPreHashStamp } from '../src/reconcile.js'

const decodeCalls: boolean[] = []
let watchedDb: string | undefined

vi.mock('../src/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof UtilModule>()
  return {
    ...actual,
    decodeSource: (...args: Parameters<typeof actual.decodeSource>) => {
      // The parse reads its text through here: note whether the index connection is mid-transaction at that moment.
      if (watchedDb !== undefined) decodeCalls.push(getDb(watchedDb).inTransaction)
      return actual.decodeSource(...args)
    },
  }
})

const roots: string[] = []

afterEach(() => {
  watchedDb = undefined
  decodeCalls.length = 0
  closeAllDbs()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('the worker parses a file before it takes the write lock', () => {
  it('never decodes or parses while the index connection is in a transaction', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-parse-lock-'))
    roots.push(root)
    const dbPath = path.join(root, 'data', 'global.db')
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    const file = path.join(root, 'proj', 'one.ts')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const bytes = Buffer.from('export function parsedOutsideTheLock(): number {\n  return 1\n}\n')
    fs.writeFileSync(file, bytes)
    const { makeIndexer } = await import('../src/worker.js')
    const index = makeIndexer(dbPath)
    watchedDb = dbPath
    const stamp = readPreHashStamp(file)
    expect(stamp, 'the pre-hash stamp is what selects the transactional path').toBeDefined()
    index(file, fingerprintContent(bytes), stamp, bytes)
    expect(decodeCalls.length, 'the file was parsed').toBeGreaterThan(0)
    expect(decodeCalls.every((inTransaction) => !inTransaction), 'every parse ran outside a transaction').toBe(true)
    const row = getDb(dbPath).prepare('SELECT name FROM symbols WHERE name = ?').get('parsedOutsideTheLock')
    expect(row, 'the rows were still written').toBeDefined()
  })
})
