/** A file parsed while the tree-sitter core loads but its language grammar does not gets the regex scan, so it must not carry the full-parse stamp: once the grammar arrives, that row has to be reparsed, and only once. Provenance: HAND-DERIVED. The fixture is written here and the expectations (which stamp a regex row carries, whether a later pass reparses it) are computed from what the freshness gate should do, not read out of src/. The missing grammar is simulated by making `require('tree-sitter-python')` throw, which is what an absent package does. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as NodeModule from 'node:module'

const MISSING_KEY = Symbol.for('tg.test.missing-grammar-packages')
const gl = globalThis as unknown as Record<symbol, Map<string, 'absent' | 'broken'> | undefined>

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeModule>()
  return {
    ...actual,
    createRequire: (url: string) => {
      const real = actual.createRequire(url)
      const wrapped = ((id: string) => {
        const mode = gl[MISSING_KEY]?.get(id)
        if (mode === 'absent') throw new Error(`Cannot find module '${id}'`)
        if (mode === 'broken') return {}
        return real(id)
      }) as NodeJS.Require
      return Object.assign(wrapped, real)
    },
  }
})

const SOURCE = 'def widget():\n    return 1\n'

function fixture(prefix: string): { file: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const file = path.join(dir, 'widget.py').replace(/\\/g, '/')
  fs.writeFileSync(file, SOURCE)
  return { file, dbPath: path.join(dir, 'idx.db') }
}

async function freshModules() {
  vi.resetModules()
  const parser = await import('../src/parser.js')
  const stamp = await import('../src/parser_stamp.js')
  const worker = await import('../src/worker.js')
  const db = await import('../src/db.js')
  const fp = await import('../src/fingerprint.js')
  await parser.loadRegexExtractors()
  return { parser, stamp, worker, db, fp }
}

function setGrammar(mode: 'absent' | 'broken' | null): void {
  gl[MISSING_KEY] = mode === null ? new Map() : new Map([['tree-sitter-python', mode]])
}

describe('a language whose grammar is missing while the core loads', () => {
  afterEach(() => {
    gl[MISSING_KEY] = undefined
  })

  it('stamps the regex row with the fallback stamp, skips it while the grammar stays missing, and reparses it once the grammar arrives', async () => {
    const { file, dbPath } = fixture('tg-nogram-')
    setGrammar('absent')
    let m = await freshModules()
    const sha = m.fp.fingerprintFile(file) as string
    m.worker.makeIndexer(dbPath)(file, sha)
    const stored = (): string | null => (m.db.getDb(dbPath).prepare('SELECT parser_sha AS p FROM files').get() as { p: string | null } | undefined)?.p ?? null
    const count = (): number => (m.db.getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n
    expect(count(), 'the regex pass must index the fixture').toBeGreaterThan(0)
    expect(stored(), 'a regex-parsed row must not claim the full tree-sitter parse').toBe(m.stamp.regexFallbackParserStamp('python'))

    m.db.getDb(dbPath).prepare('DELETE FROM symbols').run()
    m.worker.makeIndexer(dbPath)(file, sha)
    expect(count(), 'grammar still missing and file unchanged: the row is fresh, no reparse loop').toBe(0)

    setGrammar(null)
    m = await freshModules()
    m.worker.makeIndexer(dbPath)(file, sha)
    expect(count(), 'the grammar arrived: the row is reparsed').toBeGreaterThan(0)
    expect(stored()).toBe(m.stamp.parserFingerprintForLanguage('python'))

    m.db.getDb(dbPath).prepare('DELETE FROM symbols').run()
    m.worker.makeIndexer(dbPath)(file, sha)
    expect(count(), 'reparsed once, then fresh').toBe(0)
  })

  it('does not reparse on every check when the grammar loads but the parse throws', async () => {
    const { file, dbPath } = fixture('tg-brokengram-')
    setGrammar('broken')
    const m = await freshModules()
    const sha = m.fp.fingerprintFile(file) as string
    m.worker.makeIndexer(dbPath)(file, sha)
    const count = (): number => (m.db.getDb(dbPath).prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n
    expect(count(), 'the regex pass must index the fixture').toBeGreaterThan(0)
    expect((m.db.getDb(dbPath).prepare('SELECT parser_sha AS p FROM files').get() as { p: string }).p).toBe(m.stamp.parserFingerprintForLanguage('python'))

    m.db.getDb(dbPath).prepare('DELETE FROM symbols').run()
    m.worker.makeIndexer(dbPath)(file, sha)
    expect(count(), 'a parse that threw with the grammar present is not retried on every check').toBe(0)
  })
})
