/** The symbol and heading channels cut to `limit` before the Read rules dropped denied rows, and gone rows were sunk only after that cut, so a run of denied or deleted files that ranked first used up the slot and the allowed or live row was never shown. The channels now drop denied rows and sink gone rows first, then cut. PROVENANCE HAND-DERIVED: each fixture is written here so the premise holds by construction (more denied or gone files than `limit`, all ranked ahead of one allowed or live definition), and the expectations come from the shown results. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { executeParallelSearch } from '../src/search/parallel_search.js'
import type * as ReadDenyModule from '../src/read_deny.js'

// A file named denied-* is refused by a Read rule here. dropDeniedRows is replaced too: its own call to readDenial is internal to read_deny.ts, so a mock of readDenial alone never reaches the channels' row filter.
vi.mock('../src/read_deny.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ReadDenyModule>()
  const isDenied = (target: string): boolean => path.basename(target).startsWith('denied-')
  return {
    ...actual,
    readDenial: (target: string, ctx?: Parameters<typeof actual.readDenial>[1]) =>
      isDenied(target) ? `read refused: ${target}` : actual.readDenial(target, ctx),
    dropDeniedRows: <T>(rows: readonly T[], fileOf: (row: T) => string): T[] =>
      rows.filter((row) => !isDenied(fileOf(row))),
    keepAllowedRows: <T>(rows: readonly T[], fileOf: (row: T) => string): T[] =>
      rows.filter((row) => !isDenied(fileOf(row))),
  }
})

const dirs: string[] = []

afterEach(() => {
  closeAllDbs()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function project(files: Record<string, string>): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-search-cut-')))
  dirs.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, rel), text)
    indexFileSync(path.join(dir, rel), globalDbPath())
  }
  return dir
}

const COUNT = 30

describe('symbol and heading channels drop denied and deleted rows before the cut', () => {
  it('shows the allowed definition when many denied files rank ahead of it', async () => {
    const files: Record<string, string> = { 'zz-allowed.ts': 'export function zorblax(): number {\n  return 0\n}\n' }
    for (let i = 0; i < COUNT; i++) {
      files[`denied-${String(i).padStart(2, '0')}.ts`] = `export function zorblax(): number {\n  return ${i + 1}\n}\n`
    }
    const dir = project(files)
    const summary = await executeParallelSearch({ query: 'zorblax', limit: 1, projectRoot: dir, channels: ['symbol'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['zz-allowed.ts'])
    expect(JSON.stringify(summary)).not.toContain('denied-')
  }, 60_000)

  it('shows the allowed heading when many denied documents rank ahead of it', async () => {
    const files: Record<string, string> = { 'zz-guide.md': '# Guide\n\n## zorblax\n\nNotes.\n' }
    for (let i = 0; i < COUNT; i++) {
      files[`denied-${String(i).padStart(2, '0')}.md`] = `# Denied ${i}\n\n## zorblax\n\nNotes ${i}.\n`
    }
    const dir = project(files)
    const summary = await executeParallelSearch({ query: 'zorblax', limit: 1, projectRoot: dir, channels: ['heading'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['zz-guide.md'])
    expect(JSON.stringify(summary)).not.toContain('denied-')
  }, 60_000)

  it('shows the live definition when many gone files rank ahead of it', async () => {
    const files: Record<string, string> = { 'zz-live.ts': 'export function quillwort(): number {\n  return 0\n}\n' }
    for (let i = 0; i < COUNT; i++) {
      files[`gone-${String(i).padStart(2, '0')}.ts`] = `export function quillwort(): number {\n  return ${i + 1}\n}\n`
    }
    const dir = project(files)
    for (let i = 0; i < COUNT; i++) fs.rmSync(path.join(dir, `gone-${String(i).padStart(2, '0')}.ts`))
    const summary = await executeParallelSearch({ query: 'quillwort', limit: 1, projectRoot: dir, channels: ['symbol'] })
    expect(summary.results.map((r) => path.basename(r.filePath))).toEqual(['zz-live.ts'])
    expect(summary.results[0]!.deleted).toBeUndefined()
  }, 60_000)
})
