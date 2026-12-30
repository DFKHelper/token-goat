/** `answer` keeps the file a `path::name` question names, and `symbol` reads `path::name` as the name plus the file, as `read` does. Before, the where route listed every definition of the name and `symbol` said "No matches". Provenance: HAND-DERIVED. The fixtures are small source files whose definitions follow from the text alone, driven through real indexing and the real router; the question shape comes from the report's trigger `where is scripts/verify-cli-decision.js::main defined`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAnswer } from '../src/answer_router.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runSymbol } from '../src/read_symbol.js'

let root: string
let origCwd: string
let stdout: string

function indexed(rel: string, body: string): void {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, body)
  indexFileSync(normalizePath(file))
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-answer-kept-')))
  origCwd = process.cwd()
  process.chdir(root)
  indexed('scripts/kept_a.ts', 'export function zzKeptMain(): number {\n  return 1\n}\n')
  indexed('src/kept_b.ts', 'export function zzKeptMain(): number {\n  return 2\n}\n')
  indexed('src/kept_c.ts', 'export function zzKeptMain(): number {\n  return 3\n}\n')
  stdout = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true })
})

describe('answer keeps the file the question names', () => {
  it('answers `where is path::name defined` with the one named definition and says so in the via line', () => {
    const code = runAnswer({ question: 'where is scripts/kept_a.ts::zzKeptMain defined' })
    expect(code).toBe(0)
    expect(stdout.split('\n')[0]).toBe('via: token-goat symbol zzKeptMain -p --exclude-vendored --file scripts/kept_a.ts')
    expect(stdout).toContain('scripts/kept_a.ts')
    expect(stdout).not.toContain('kept_b.ts')
    expect(stdout).not.toContain('kept_c.ts')
  })

  it('quotes a path with a space in the via line the way the other routes do', () => {
    indexed('my dir/kept_sp.ts', 'export function zzKeptSpaced(): number {\n  return 5\n}\n')
    const code = runAnswer({ question: 'where is "my dir/kept_sp.ts::zzKeptSpaced" defined' })
    expect(code).toBe(0)
    expect(stdout.split('\n')[0]).toMatch(/^via: token-goat symbol zzKeptSpaced -p --exclude-vendored --file ["']my dir\/kept_sp\.ts["']$/)
  })

  it('still lists every definition of a bare name', () => {
    const code = runAnswer({ question: 'where is zzKeptMain defined' })
    expect(code).toBe(0)
    expect(stdout.split('\n')[0]).toBe('via: token-goat symbol zzKeptMain -p --exclude-vendored')
    for (const f of ['scripts/kept_a.ts', 'src/kept_b.ts', 'src/kept_c.ts']) expect(stdout).toContain(f)
  })
})

describe('symbol reads path::name as the name plus the file', () => {
  it('finds the one definition in the named file', () => {
    const r = runSymbol({ name: 'scripts/kept_a.ts::zzKeptMain', projectRoot: root })
    expect(r.text).not.toContain('No matches')
    expect(r.code).toBe(0)
    expect(r.text).toContain('kept_a.ts')
    expect(r.text).not.toContain('kept_b.ts')
  })

  it('still says No matches when the path half is no indexed file', () => {
    const r = runSymbol({ name: 'scripts/nothere.ts::zzKeptMain', projectRoot: root })
    expect(r.code).toBe(1)
    expect(r.text).toContain('No matches')
  })

  it('looks a name that itself holds two colons up whole first', () => {
    // A markdown heading is indexed under its whole text, so this name holds `::` and also reads as an indexed path plus a name.
    indexed('docs/kept_whole.md', '# scripts/kept_a.ts::zzKeptMain\n\nheading body text\n')
    const r = runSymbol({ name: 'scripts/kept_a.ts::zzKeptMain', projectRoot: root })
    expect(r.code).toBe(0)
    expect(r.text).toContain('kept_whole.md')
    expect(r.text).not.toContain('return 1')
  })
})
