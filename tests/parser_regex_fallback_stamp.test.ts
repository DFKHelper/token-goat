/** A file indexed while the tree-sitter core binding will not load gets the coarse regex scan, not a tree-sitter parse, so it must not carry the stamp a full parse writes: once the binding loads, that row has to be reparsed. Provenance: HAND-DERIVED. The fixture is written here, and the expectations (what stamp a regex-parsed row carries, whether a later pass reparses it) are computed from what the parser and the freshness gate should do, not read back out of src/. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { getDb } from '../src/db.js'
import { fingerprintFile } from '../src/fingerprint.js'
import { indexFileSync, setTreeSitterCoreForTesting, treeSitterCoreAvailable } from '../src/parser.js'
import { parserFingerprintForLanguage, regexFallbackParserStamp } from '../src/parser_stamp.js'
import { parserStampCurrent } from '../src/stamp_authority.js'
import { normalizePath } from '../src/util.js'
import { makeIndexer } from '../src/worker.js'
import { clearModuleCaches } from '../src/reset.js'

const SOURCE = 'export function widget(): number {\n  return 1\n}\n'
const MISSING_BINDING = new Error('tree-sitter binding not installed')

function fixture(prefix: string): { file: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const file = normalizePath(path.join(dir, 'Widget.ts'))
  fs.writeFileSync(file, SOURCE)
  return { file, dbPath: path.join(dir, 'idx.db') }
}

function storedParserSha(dbPath: string): string | null {
  const row = getDb(dbPath).prepare('SELECT parser_sha AS p FROM files').get() as { p: string | null } | undefined
  return row?.p ?? null
}

function symbolCount(dbPath: string): number {
  return (getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n
}

describe('regex-parsed rows under a missing tree-sitter binding', () => {
  beforeEach(() => {
    clearModuleCaches()
  })

  afterEach(() => {
    setTreeSitterCoreForTesting(undefined)
  })

  it('stamps a row written by the regex fallback with something other than the full parser fingerprint', () => {
    const { file, dbPath } = fixture('tg-rxfb-stamp-')
    setTreeSitterCoreForTesting(null, MISSING_BINDING)
    indexFileSync(file, dbPath)

    expect(storedParserSha(dbPath), 'the row must carry a stamp').not.toBeNull()
    expect(storedParserSha(dbPath), 'a regex-parsed row must not claim the full tree-sitter parse').not.toBe(parserFingerprintForLanguage('typescript'))
  })

  it('reparses a row the regex pass wrote once the binding loads', () => {
    const { file, dbPath } = fixture('tg-rxfb-reload-')
    setTreeSitterCoreForTesting(null, MISSING_BINDING)
    const sha = fingerprintFile(file) as string
    makeIndexer(dbPath)(file, sha)
    expect(symbolCount(dbPath), 'the regex pass must index the fixture, or emptiness proves nothing later').toBeGreaterThan(0)

    setTreeSitterCoreForTesting(undefined)
    expect(treeSitterCoreAvailable(), 'the real binding must load on this host, or this reload case proves nothing').toBe(true)
    getDb(dbPath).prepare('DELETE FROM symbols').run()
    makeIndexer(dbPath)(file, sha)

    expect(symbolCount(dbPath), 'a regex-parsed row must be reparsed once the tree-sitter binding is back').toBeGreaterThan(0)
  })

  it('does not reparse on a second pass while the binding is still missing, so the gate cannot loop', () => {
    const { file, dbPath } = fixture('tg-rxfb-twice-')
    setTreeSitterCoreForTesting(null, MISSING_BINDING)
    const sha = fingerprintFile(file) as string
    makeIndexer(dbPath)(file, sha)
    expect(symbolCount(dbPath), 'the first pass must index the fixture, or the second pass proves nothing').toBeGreaterThan(0)

    getDb(dbPath).prepare('DELETE FROM symbols').run()
    makeIndexer(dbPath)(file, sha)

    expect(symbolCount(dbPath), 'a second pass with the binding still missing must find its own regex row fresh and skip it').toBe(0)
  })
})

describe('parserStampCurrent on a regex-fallback stamp', () => {
  it('counts the stamp as current only while the binding is still missing', () => {
    const { dbPath } = fixture('tg-rxfb-unit-')
    const stamp = regexFallbackParserStamp('typescript')

    expect(parserStampCurrent(dbPath, stamp, 'typescript', () => false), 'binding missing: the regex row is current').toBe(true)
    expect(parserStampCurrent(dbPath, stamp, 'typescript', () => true), 'binding loaded: the regex row is stale and gets reparsed').toBe(false)
  })
})
