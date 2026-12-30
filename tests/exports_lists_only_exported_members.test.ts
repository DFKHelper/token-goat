/** `exports` lists a JS or TS name only when the module exports it, not a class member whose text starts with `export` or `public`, and reads a body over the stored cap from disk. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runExports } from '../src/read_inspect.js'
import { runSkeleton } from '../src/read_outline.js'
import { captureStdout } from './helpers/capture-stdout.js'

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exports-only-')))
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

function indexed(file: string, text: string): string {
  const abs = path.join(root, file)
  fs.writeFileSync(abs, text)
  indexFileSync(normalizePath(abs), globalDbPath())
  return abs
}

function exportedNames(file: string, text: string): string[] {
  const abs = indexed(file, text)
  let code = -1
  const out = captureStdout(() => {
    code = runExports({ file: abs, json: true, projectRoot: root })
  })
  expect(code, out).toBe(0)
  return (JSON.parse(out) as Array<{ name: string }>).map((r) => r.name).sort()
}

describe('exports in a JS or TS module', () => {
  // HAND-DERIVED: `exportCsv` and `public start` are members of a class that is not exported; only `Plain` is a module export.
  it('does not list a class member whose name starts with export or whose text starts with public', () => {
    const names = exportedNames('cls.ts', 'export class Plain {\n  public start(): void {}\n  exportCsv(): string { return "" }\n  exports(): void {}\n}\n')
    expect(names).toEqual(['Plain'])
  })

  it('does not list members of a class that is not exported', () => {
    const names = exportedNames('hidden.ts', 'class Hidden {\n  public start(): void {}\n  exportCsv(): string { return "" }\n}\nexport function shown(): void {}\n')
    expect(names).toEqual(['shown'])
  })

  // HAND-DERIVED: each source line below is an export form of the ECMAScript module grammar or the CommonJS convention.
  it('still lists every real export form', () => {
    const text = [
      'export default function main(): void {}',
      'const a = 1',
      'const b = 2',
      'export { a, b }',
      "export * from './other'",
      'export type Shape = { w: number }',
      'export async function load(): Promise<void> {}',
      'export const k = 3',
      'export interface Opts { x: number }',
      '',
    ].join('\n')
    expect(exportedNames('forms.ts', text)).toEqual(['Opts', 'Shape', 'a', 'b', 'k', 'load', 'main'].sort())
  })

  // CAPTURE: the index stores these three as functions whose body starts with the CommonJS assignment; `one` is not exported.
  it('lists CommonJS exports and not a plain function beside them', () => {
    const text = 'exports.run = function run() {}\nmodule.exports = function build() {}\nmodule.exports.x = function x() {}\nfunction one() {}\n'
    expect(exportedNames('cjs.js', text)).toEqual(['build', 'run', 'x'])
  })
})

describe('exports and skeleton of a symbol over the stored body cap', () => {
  // HAND-DERIVED: the repeated member line pushes the outer class past 128 KB, the cap above which the index stores an empty body.
  function bigCs(): string {
    const members = Array.from({ length: 4000 }, (_, i) => `    public int Field${i} = ${i}; // padding padding padding\n`).join('')
    return `namespace Demo\n{\n    public class Huge\n    {\n${members}    }\n}\n`
  }

  it('exports lists the outer public class', () => {
    expect(bigCs().length).toBeGreaterThan(140_000)
    const names = exportedNames('Huge.cs', bigCs())
    expect(names).toContain('Huge')
  })

  it('skeleton shows the first body line of the outer class', () => {
    const abs = indexed('Huge2.cs', bigCs())
    const res = runSkeleton({ file: abs, projectRoot: root })
    expect(res.code, res.text).toBe(0)
    expect(res.text).toMatch(/class\s+Huge\s+public class Huge\b/)
  })
})
