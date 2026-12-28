/** `exports` and `imports` read every language the index knows or say they do not. FIXTURE PROVENANCE: HAND-DERIVED, small source files written here; the expected names are read off the source lines by hand, not from the extractor. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { exportsAreRead, extractExportNames, extractImports, importsAreRead } from '../src/import_export_extract.js'
import { EXTENSION_LANGUAGE, FILENAME_LANGUAGE, LANGUAGE_SPECS } from '../src/language_specs.js'
import { runExports, runImports } from '../src/read_inspect.js'

let dir: string
let origCwd: string

beforeEach(() => {
  origCwd = process.cwd()
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-readers-')))
  process.chdir(dir)
})

afterEach(() => {
  process.chdir(origCwd)
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function capture(fn: () => number): { code: number; stdout: string } {
  let stdout = ''
  const outW = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  try {
    return { code: fn(), stdout }
  } finally {
    process.stdout.write = outW
  }
}

const NOTICE = 'is not read by this command'

describe('a language spec extension the hand lists missed', () => {
  it('exports reads a .pyi stub like a .py file', () => {
    expect(extractExportNames('def f(): ...\nclass K: ...\ndef _hidden(): ...\n', '.pyi')).toEqual(['f', 'K'])
  })

  it('imports reads .zsh, .ksh and .bats like .sh', () => {
    for (const ext of ['.zsh', '.ksh', '.bats']) expect(extractImports('source ./lib.sh\n', ext)).toEqual(['./lib.sh'])
  })

  it('imports reads .hxx like .hpp, .psd1 like .ps1 and .ruby like .rb', () => {
    expect(extractImports('#include "a.h"\n', '.hxx')).toEqual(['a.h'])
    expect(extractImports("require 'json'\n", '.ruby')).toEqual(['json'])
    expect(extractImports('. ./lib.ps1\n', '.psd1')).toEqual(extractImports('. ./lib.ps1\n', '.ps1'))
  })
})

describe('extractExportNames on TypeScript', () => {
  const names = (src: string): string[] => extractExportNames(src, '.ts')

  it('does not add the keyword of `export const enum`', () => {
    expect(names('export const enum Color { Red }\n')).toEqual(['Color'])
  })

  it('does not add `extends` for an anonymous default class', () => {
    expect(names('export default class extends Base {}\n')).toEqual([])
    expect(names('export default class Foo extends Base {}\n')).toEqual(['Foo'])
  })

  it('adds the namespace of `export * as ns from`', () => {
    expect(names("export * as ns from './ns'\n")).toEqual(['ns'])
  })

  it('adds every name of a multi-declarator export', () => {
    expect(names('export const a1 = 1, b1 = 2\n')).toEqual(['a1', 'b1'])
  })

  it('adds no name for a comma inside an initializer, a type or a string', () => {
    expect(names('export const fn = f(1, 2), after = 3\n')).toEqual(['fn', 'after'])
    expect(names("export const s = 'x, y', t = [1, 2, 3]\n")).toEqual(['s', 't'])
    expect(names('export const m: Map<string, number> = new Map(), z = 0\n')).toEqual(['m', 'z'])
    expect(names('export const o = { a: 1, b: 2 }, p = 1\n')).toEqual(['o', 'p'])
  })

  it('adds no name from a type argument or a type parameter list', () => {
    expect(names('export const m = new Map<string, number>()\n')).toEqual(['m'])
    expect(names('export const f = <T, U>(x: T, y: U) => x\n')).toEqual(['f'])
    expect(names('export const k: Record<string, Array<number>> = {}, k2 = 1\n')).toEqual(['k', 'k2'])
  })

  it('adds no name from a comment', () => {
    expect(names('export const MAX = 20 // per file, capped\n')).toEqual(['MAX'])
    expect(names('export const c1 = 1 /* x, y */, c2 = 2\n')).toEqual(['c1', 'c2'])
    expect(names('// export const ghost = 1\nexport const real = 1\n')).toEqual(['real'])
  })

  it('adds every export written on one line', () => {
    expect(names('export const a=1;export const b=2\n')).toEqual(['a', 'b'])
  })

  it('keeps a comparison as a comparison', () => {
    expect(names('export const g = a < 3, h = b > 4\n')).toEqual(['g', 'h'])
  })

  it('adds no name from a regular expression or a template string', () => {
    expect(names("export const re = /a,b'/, r2 = 1\n")).toEqual(['re', 'r2'])
    expect(names('export const r3 = /"x,y/, r4 = 1\n')).toEqual(['r3', 'r4'])
    expect(names('export const t = `a, ${b, c} d`, t2 = 1\n')).toEqual(['t', 't2'])
  })

  it('adds the names a destructuring export binds', () => {
    expect(names('export const { p, q: r } = obj\n')).toEqual(['p', 'r'])
    expect(names('export const [x1, , y1] = arr\n')).toEqual(['x1', 'y1'])
    expect(names('export const { d = 1, ...rest } = obj, after = 2\n')).toEqual(['d', 'rest', 'after'])
    expect(names('export const { a: { b }, c: [e] } = obj\n')).toEqual(['b', 'e'])
    expect(names('export const { k = z ? 1 : 2 } = obj\n')).toEqual(['k'])
  })

  it('adds the name of an inline `type` re-export, not the keyword', () => {
    expect(names('const A = 1\nexport { type A, b as c, type d as e }\n')).toEqual(['A', 'c', 'e'])
  })

  it('adds a quoted export name as written', () => {
    expect(names("const x = 1\nexport { x as 'a-b', x as \"c-d\" }\n")).toEqual(["'a-b'", '"c-d"'])
  })

  it('adds no name from an export written inside a template string', () => {
    expect(names('const s = `\nexport const ghost = 1\n`\nexport const real = 1\n')).toEqual(['real'])
  })

  it('adds a name whose annotation holds an object type with semicolons', () => {
    expect(names('export const cfg: Readonly<Partial<Record<K, { readonly a: string; readonly b: number }>>> = {}, z = 1\n')).toEqual(['cfg', 'z'])
  })

  it('continues a declarator list across a line that ends in a comma', () => {
    expect(names('export const u1 = 1,\n  u2 = 2\nconst notExported = 3, other = 4\n')).toEqual(['u1', 'u2'])
  })
})

describe('Kotlin exports', () => {
  it('lists public top-level declarations and skips private, internal and nested ones', () => {
    const src = ['package a', 'fun pub() {}', 'class C { fun inner() {} }', 'private fun hidden() {}', 'internal class Hid', 'object Single', 'val answer = 1', 'data class D(val x: Int)', ''].join('\n')
    expect(extractExportNames(src, '.kt')).toEqual(['pub', 'C', 'Single', 'answer', 'D'])
  })
})

describe('the commands name a language they do not read', () => {
  it('exports on a .pyi file lists the stub names', () => {
    fs.writeFileSync(path.join(dir, 'a.pyi'), 'def f(): ...\n')
    expect(capture(() => runExports({ file: 'a.pyi', projectRoot: dir })).stdout).not.toContain('No exported symbols found')
  })

  it('walks every extension and basename of every language spec: a reader or the notice, never a bare "none found"', () => {
    const files = new Set<string>()
    for (const spec of LANGUAGE_SPECS) for (const e of spec.extensions) files.add(`probe${e}`)
    for (const b of FILENAME_LANGUAGE.keys()) files.add(b)
    expect(EXTENSION_LANGUAGE.size).toBeGreaterThan(100)
    const bad: string[] = []
    for (const file of files) {
      fs.writeFileSync(path.join(dir, file), '\n')
      const ex = capture(() => runExports({ file, projectRoot: dir })).stdout
      const im = capture(() => runImports({ file, projectRoot: dir })).stdout
      const exRead = exportsAreRead('\n', file)
      const imRead = importsAreRead('\n', file)
      if (exRead ? ex.includes(NOTICE) || !ex.includes('No exported symbols found') : !ex.includes(NOTICE) || ex.includes('No exported symbols found')) bad.push(`exports ${file}: ${ex.trim()}`)
      if (imRead ? im.includes(NOTICE) || !im.includes('No imports found') : !im.includes(NOTICE) || im.includes('No imports found')) bad.push(`imports ${file}: ${im.trim()}`)
      if (!ex.includes('outline') && !exRead) bad.push(`exports ${file} notice lacks outline`)
    }
    expect(bad).toEqual([])
  })

  it('names the outline command and the language', () => {
    fs.writeFileSync(path.join(dir, 'a.dart'), '\n')
    const out = capture(() => runExports({ file: 'a.dart', projectRoot: dir })).stdout
    expect(out).toContain(NOTICE)
    expect(out).toContain('token-goat outline')
    expect(out.toLowerCase()).toContain('(dart)')
  })

  it('keeps the plain sentence for a language it does read', () => {
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'const hidden = 1\n')
    expect(capture(() => runExports({ file: 'plain.ts', projectRoot: dir })).stdout).toContain('No exported symbols found')
    expect(capture(() => runImports({ file: 'plain.ts', projectRoot: dir })).stdout).toContain('No imports found')
  })
})
