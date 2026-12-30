/** A `symbol` miss on a partly indexed project says how much of it was never indexed, in text and in the JSON document. Provenance: HAND-DERIVED. Four tracked .ts files are eligible for the indexer and two of them get rows, so the line follows from the fixture, not from the code (index_health.ts::indexCoverageLine builds the sentence). */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runSymbol } from '../src/read_symbol.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string

beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-symbol-coverage-')))
  for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) fs.writeFileSync(path.join(root, f), `export function fn_${f.slice(0, 1)}(): number {\n  return 1\n}\n`)
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

function indexFiles(names: string[]): void {
  for (const n of names) indexFileSync(path.join(root, n), globalDbPath())
}

describe('symbol with no match', () => {
  it('names the files that were never indexed', () => {
    indexFiles(['a.ts', 'b.ts'])
    const r = runSymbol({ name: 'zzNoSuchSymbol', limit: 20, projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).toContain('indexed 2 of 4 files in this project, 2 not indexed; an empty result does not cover them.')
  })

  it('adds no coverage line when every file is indexed', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const r = runSymbol({ name: 'zzNoSuchSymbol', limit: 20, projectRoot: root })
    expect(r.text).not.toContain('files in this project')
  })

  it('carries the coverage in the JSON document, which still parses', () => {
    indexFiles(['a.ts', 'b.ts'])
    const r = runSymbol({ name: 'zzNoSuchSymbol', limit: 20, json: true, projectRoot: root })
    const doc = JSON.parse(r.text) as { items: unknown[]; totalCount: number; indexCoverage?: string }
    expect(doc.items).toEqual([])
    expect(doc.totalCount).toBe(0)
    expect(doc.indexCoverage).toContain('indexed 2 of 4 files in this project, 2 not indexed')
  })

  it('leaves a complete index out of the JSON document too', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const r = runSymbol({ name: 'zzNoSuchSymbol', limit: 20, json: true, projectRoot: root })
    expect(JSON.parse(r.text)).not.toHaveProperty('indexCoverage')
  })
})
