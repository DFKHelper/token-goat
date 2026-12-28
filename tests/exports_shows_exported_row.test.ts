/** `exports` prints the kind and lines of the row that is the export, not of a same-named method or earlier namesake the index also holds, and reads a `.tsx` type argument list as a type, not as JSX text. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { extractExportNames } from '../src/import_export_extract.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runExports } from '../src/read_inspect.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exports-row-')))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

interface ExportRow { name: string; kind: string; lineStart: number | null; lineEnd: number | null }

function exportRows(file: string, text: string): ExportRow[] {
  const abs = path.join(root, file)
  fs.writeFileSync(abs, text)
  indexFileSync(normalizePath(abs), globalDbPath())
  let code = -1
  const out = captureStdout(() => {
    code = runExports({ file: abs, json: true, projectRoot: root })
  })
  expect(code, out).toBe(0)
  return JSON.parse(out) as ExportRow[]
}

describe('exports shows the row that is the export', () => {
  // HAND-DERIVED: line 2 is the method `start`, line 4 the exported function; the method sorts first by line.
  it('does not show a method of the same name for an exported function', () => {
    const rows = exportRows('runner.ts', 'class Runner {\n  start(): void {}\n}\nexport function start(): void {}\n')
    expect(rows.find((r) => r.name === 'start')).toMatchObject({ kind: 'function', lineStart: 4, lineEnd: 4 })
  })

  it('shows the first exported overload, not a method defined before them', () => {
    const rows = exportRows('over.ts', 'class Runner {\n  load(): void {}\n}\nexport function load(a: string): void\nexport function load(a: number): void\nexport function load(a: unknown): void {}\n')
    const row = rows.find((r) => r.name === 'load')
    expect(row?.kind).toBe('function')
    expect(row?.lineStart).toBe(4)
  })

  it('shows a class method of the same name only when the method is what is exported', () => {
    const rows = exportRows('plain.ts', 'export class Box {\n  open(): void {}\n}\nexport function open(): void {}\n')
    expect(rows.find((r) => r.name === 'Box')).toMatchObject({ kind: 'class', lineStart: 1 })
    expect(rows.find((r) => r.name === 'open')).toMatchObject({ kind: 'function', lineStart: 4 })
  })

  it('prints the text form with the exported row too', () => {
    const abs = path.join(root, 'text.ts')
    fs.writeFileSync(abs, 'class Runner {\n  go(): void {}\n}\nexport function go(): void {}\n')
    indexFileSync(normalizePath(abs), globalDbPath())
    const out = captureStdout(() => {
      runExports({ file: abs, projectRoot: root })
    })
    expect(out).toContain('function   go (4-4)')
  })
})

describe('a type argument list in a .tsx file is not JSX text', () => {
  // HAND-DERIVED: `Array<string>` opens a type argument list right after a letter; the `//` after it starts a comment that holds an export-shaped phrase.
  it('does not read the comment after Array<string> as text', () => {
    const names = extractExportNames('const a: Array<string> // export const old = 1\nexport const kept = 2\n', '.tsx')
    expect(names).toEqual(['kept'])
  })

  it('keeps a later export when a comment after a type argument list holds a lone backtick', () => {
    const names = extractExportNames('const a: Map<string, number> // x = `\nexport const later = 1\nconst t = `y`\n', '.tsx')
    expect(names).toEqual(['later'])
  })

  it.each(['a1', '_x', '$x'])('treats a tag after %s as a type argument', (id) => {
    const names = extractExportNames(`const v = ${id}<string> // export const old = 1\nexport const kept = 2\n`, '.tsx')
    expect(names).toEqual(['kept'])
  })

  it('still reads a tag opened after an operator or a paren as JSX', () => {
    const names = extractExportNames('const v = (<div>a ` b</div>)\nexport const later = 1\n', '.tsx')
    expect(names).toEqual(['later'])
  })
})
