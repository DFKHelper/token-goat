/** `symbol NAME` listed another project's rows without saying none was from the project it ran in, and answered "No matches" to `Class.method`, a form `read` accepts. Provenance: HAND-DERIVED. Each file is written by hand and indexed through the real parser; which class owns a method follows from the source written here, worked out without the code. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { removeFileFromIndex } from '../src/index_prune.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runParallelSearch } from '../src/search/search_cli.js'
import { runSymbol } from '../src/read_symbol.js'

let mine: string
let other: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const seeded: string[] = []

function makeProject(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: dir })
  return dir
}

function seed(dir: string, rel: string, body: string, index = true): string {
  const file = path.join(dir, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  if (index) {
    indexFileSync(normalizePath(file), globalDbPath())
    seeded.push(normalizePath(file))
  }
  return normalizePath(file)
}

// HAND-DERIVED: this project tracks four eligible .ts files and indexes two of them, so its index is partial; the other project defines the one name searched for.
beforeEach(() => {
  mine = makeProject('tg-symlocal-mine-')
  other = makeProject('tg-symlocal-other-')
  seed(mine, 'a.ts', 'export function fnA(): number {\n  return 1\n}\n')
  seed(mine, 'b.ts', 'export function fnB(): number {\n  return 2\n}\n')
  seed(mine, 'c.ts', 'export function fnC(): number {\n  return 3\n}\n', false)
  seed(mine, 'd.ts', 'export function fnD(): number {\n  return 4\n}\n', false)
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: mine })
  seed(other, 'lib.ts', 'export function elsewhereOnlyFn(): number {\n  return 9\n}\n')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(mine)
})

afterEach(() => {
  cwdSpy.mockRestore()
  // The index is shared by the whole file, so a later row would meet this one's rows.
  for (const file of seeded.splice(0)) removeFileFromIndex(getDb(globalDbPath()), file)
  closeAllDbs()
  fs.rmSync(mine, { recursive: true, force: true })
  fs.rmSync(other, { recursive: true, force: true })
})

const NONE_LOCAL = 'none of these matches is in this project'

describe('symbol when no match is from the project it runs in', () => {
  it('says so in one line and names the partial index', () => {
    const { text, code } = runSymbol({ name: 'elsewhereOnlyFn' })
    expect(code).toBe(0)
    expect(text).toContain('# elsewhereOnlyFn')
    expect(text.split('\n').filter((l) => l.includes(NONE_LOCAL))).toHaveLength(1)
    expect(text).toContain('indexed 2 of 4 files in this project, 2 not indexed')
  })

  it('says it without a coverage line when the index is complete', () => {
    indexFileSync(path.join(mine, 'c.ts'), globalDbPath())
    indexFileSync(path.join(mine, 'd.ts'), globalDbPath())
    const { text } = runSymbol({ name: 'elsewhereOnlyFn' })
    expect(text).toContain(NONE_LOCAL)
    expect(text).not.toContain('files in this project')
  })

  it('carries the same fact in --json', () => {
    const parsed = JSON.parse(runSymbol({ name: 'elsewhereOnlyFn', json: true }).text) as { items: unknown[]; noneInThisProject?: boolean; indexCoverage?: string }
    expect(parsed.items).toHaveLength(1)
    expect(parsed.noneInThisProject).toBe(true)
    expect(parsed.indexCoverage).toContain('indexed 2 of 4 files')
  })

  it('says nothing when a match is from this project', () => {
    seed(other, 'twin.ts', 'export function fnA(): number {\n  return 7\n}\n')
    const { text } = runSymbol({ name: 'fnA' })
    expect(text).not.toContain(NONE_LOCAL)
    const parsed = JSON.parse(runSymbol({ name: 'fnA', json: true }).text) as { noneInThisProject?: boolean }
    expect(parsed.noneInThisProject).toBeUndefined()
  })
})

// HAND-DERIVED: two classes each define resolve; only TypedRefsSession's returns 'typed'.
describe('symbol Class.method', () => {
  beforeEach(() => {
    seed(mine, 'svc.ts', "export class TypedRefsSession {\n  resolve(): string {\n    return 'typed'\n  }\n}\nexport class OtherSession {\n  resolve(): string {\n    return 'other'\n  }\n}\n")
  })

  it('finds the method of the named class only', () => {
    const { text, code } = runSymbol({ name: 'TypedRefsSession.resolve' })
    expect(code).toBe(0)
    expect(text).toContain("return 'typed'")
    expect(text).not.toContain("return 'other'")
  })

  it('counts only the owned rows in --json', () => {
    const parsed = JSON.parse(runSymbol({ name: 'TypedRefsSession.resolve', json: true }).text) as { items: unknown[]; totalCount: number }
    expect(parsed.items).toHaveLength(1)
    expect(parsed.totalCount).toBe(1)
  })

  it('still answers no match when the class does not own the member', () => {
    const { text, code } = runSymbol({ name: 'NoSuchClass.resolve' })
    expect(code).toBe(1)
    expect(text).toContain('No matches')
  })
})

describe('search with hits on a partial index', () => {
  it('prints the coverage line beside the hits', async () => {
    const { text } = await runParallelSearch({ query: 'fnA', channels: ['symbol'], projectRoot: mine, json: false })
    expect(text).toContain('fnA')
    expect(text).toContain('indexed 2 of 4 files in this project, 2 not indexed')
  })

  it('prints no coverage line when the index is complete', async () => {
    indexFileSync(path.join(mine, 'c.ts'), globalDbPath())
    indexFileSync(path.join(mine, 'd.ts'), globalDbPath())
    const { text } = await runParallelSearch({ query: 'fnA', channels: ['symbol'], projectRoot: mine, json: false })
    expect(text).toContain('fnA')
    expect(text).not.toContain('files in this project')
  })
})
