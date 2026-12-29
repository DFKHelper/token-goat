/** Declaration files beside a script, a dynamic import with an options argument, a relative import that leads to no file, and a tracked test file that is gone from disk. */
// Provenance: HAND-DERIVED. The import-attributes form `import('./x.json', { with: { type: 'json' } })` follows https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import (read for this test); the files and their imports are written out below.
import { execFileSync } from 'node:child_process'
import fsDefault from 'node:fs'
import * as fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { computeAffected } from '../src/affected.js'
import { extractImports } from '../src/import_export_extract.js'
import { buildImportGraph, untracedNoticeFor } from '../src/import_graph.js'

let root: string

function put(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}

function track(): void {
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root, stdio: 'ignore' }) }
  git('init')
  git('add', '-A')
}

function rel(file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dangling-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a relative import beside a script and its declaration file', () => {
  it('links the declaration file as well as the script', () => {
    put('src/model.js', 'export const m = 1\n')
    put('src/model.d.ts', 'export declare const m: number\n')
    put('src/use/a.ts', "import { m } from '../model.js'\nvoid m\n")
    track()
    const graph = buildImportGraph(root)
    expect((graph.graph.get(path.join(root, 'src/use/a.ts')) ?? []).map(rel).sort()).toEqual(['src/model.d.ts', 'src/model.js'])
    expect([...(graph.importedBy.get(path.join(root, 'src/model.d.ts')) ?? [])].map(rel)).toEqual(['src/use/a.ts'])
  })

  it('reaches a test through the declaration file of the changed module', () => {
    put('src/model.d.ts', 'export declare const m: number\n')
    put('src/model.js', 'export const m = 1\n')
    put('test/m.test.ts', "import { m } from '../src/model.js'\nvoid m\n")
    track()
    expect(computeAffected({ files: ['src/model.d.ts'], cwd: root }).testFiles).toEqual(['test/m.test.ts'])
  })
})

describe('a dynamic import with a second argument', () => {
  it('is read when the options carry an import attribute', () => {
    expect(extractImports("const p = await import('./package.json', { with: { type: 'json' } })\n", '.ts')).toEqual(['./package.json'])
  })

  it('still reads the one-argument form and ignores a computed specifier', () => {
    expect(extractImports("import('./a.js')\nimport(name, { with: {} })\n", '.ts')).toEqual(['./a.js'])
  })

  it('reads a long run of unclosed import( calls in bounded work', () => {
    const text = 'import('.repeat(30_000)
    expect(extractImports(text, '.ts')).toEqual([])
  })
})

describe('a relative import that leads to no tracked file', () => {
  it('is named as not traced, for the importers answer and for affected', () => {
    put('src/a.ts', "import { gone } from './generated.js'\nvoid gone\n")
    put('src/b.ts', 'export const b = 1\n')
    put('test/a.test.ts', "import './../src/a.js'\n")
    track()
    const graph = buildImportGraph(root)
    expect(graph.untraced.get('TypeScript/JavaScript unresolved-relative')).toBe(1)
    expect(untracedNoticeFor(graph, path.join(root, 'src/b.ts'))).toContain('unresolved-relative imports (1 file)')
    expect(computeAffected({ files: ['src/b.ts'], cwd: root }).notTraced).toContain('unresolved-relative imports (1 file)')
  })

  it('adds no notice when every relative import resolves', () => {
    put('src/a.ts', "import { b } from './b.js'\nvoid b\n")
    put('src/b.ts', 'export const b = 1\n')
    track()
    expect(buildImportGraph(root).untraced.size).toBe(0)
  })
})

describe('a tracked test file that is gone from disk', () => {
  it('is left out of the affected tests', () => {
    put('src/a.ts', 'export const a = 1\n')
    put('test/a.test.ts', "import { a } from '../src/a.js'\nvoid a\n")
    put('test/b.test.ts', "import { a } from '../src/a.js'\nvoid a\n")
    track()
    fs.rmSync(path.join(root, 'test/b.test.ts'))
    expect(computeAffected({ files: ['src/a.ts', 'test/b.test.ts'], cwd: root }).testFiles).toEqual(['test/a.test.ts'])
  })
})

describe('the files the graph build reads', () => {
  // A file counts as read when its path is the first argument of a readFileSync call made during the build.
  function readDuringBuild(): { reads: Set<string>; graph: ReturnType<typeof buildImportGraph> } {
    const real = fsDefault.readFileSync
    const reads = new Set<string>()
    const spy = vi.spyOn(fsDefault, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string') reads.add(rel(file))
      return (real as (...a: unknown[]) => unknown)(file, ...rest)
    }) as typeof fs.readFileSync)
    syncBuiltinESMExports()
    try {
      return { reads, graph: buildImportGraph(root) }
    } finally {
      spy.mockRestore()
      syncBuiltinESMExports()
    }
  }

  it('skips a file whose kind holds no import and still gives it an entry', () => {
    put('src/a.ts', "import { b } from './b.js'\nvoid b\n")
    put('src/b.ts', 'export const b = 1\n')
    put('docs/notes.md', 'use the thing\n')
    put('data/blob.bin', 'import x\n')
    put('data/list.txt', 'require y\n')
    put('src/c.go', 'package c\n')
    put('src/d.m', '#import <Foundation/Foundation.h>\n@interface D\n@end\n')
    track()
    const { reads, graph } = readDuringBuild()
    expect(['src/a.ts', 'src/b.ts', 'src/c.go', 'src/d.m'].filter((f) => !reads.has(f))).toEqual([])
    expect(['docs/notes.md', 'data/blob.bin', 'data/list.txt'].filter((f) => reads.has(f))).toEqual([])
    for (const f of ['docs/notes.md', 'data/blob.bin', 'data/list.txt']) expect(graph.graph.get(path.join(root, f))).toEqual([])
    expect([...(graph.importedBy.get(path.join(root, 'src/b.ts')) ?? [])].map(rel)).toEqual(['src/a.ts'])
  })
})
