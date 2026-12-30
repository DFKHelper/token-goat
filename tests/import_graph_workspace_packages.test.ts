/** An import by the name of a package that lives in the same repository, or through a tracked tsconfig's `paths` and `baseUrl`, is traced to its source file; what cannot be resolved is named as not traced. */
// Provenance: HAND-DERIVED. The package.json fields (`name`, `main`, `types`, `exports`) follow https://nodejs.org/api/packages.html and the tsconfig fields (`paths`, `baseUrl`, `extends`) follow https://www.typescriptlang.org/tsconfig, read for this test; the files and their imports are written out below.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { computeAffected } from '../src/affected.js'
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

function importersOf(file: string): string[] {
  const graph = buildImportGraph(root)
  return [...(graph.importedBy.get(path.join(root, file)) ?? [])].map(rel).sort()
}

function noticeFor(file: string): string | null {
  return untracedNoticeFor(buildImportGraph(root), path.join(root, file))
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-workspace-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('an import by the name of a package in the same repository', () => {
  it('reaches the source file that the package main in a build folder was built from', () => {
    put('packages/utils/package.json', JSON.stringify({ name: '@sequelize/utils', main: './lib/index.js', types: './lib/index.d.ts' }))
    put('packages/utils/src/index.ts', 'export const u = 1\n')
    put('packages/core/src/a.ts', "import { u } from '@sequelize/utils'\nexport const a = u\n")
    put('packages/core/test/a.test.ts', "import { a } from '../src/a.js'\nvoid a\n")
    track()
    expect(importersOf('packages/utils/src/index.ts')).toEqual(['packages/core/src/a.ts'])
    const affected = computeAffected({ files: ['packages/utils/src/index.ts'], cwd: root })
    expect(affected.testFiles).toEqual(['packages/core/test/a.test.ts'])
    expect(affected.notTraced).toBeUndefined()
  })

  it('reaches the file a plain main names when that file is tracked', () => {
    put('packages/plain/package.json', JSON.stringify({ name: 'plain-pkg', main: 'entry.js' }))
    put('packages/plain/entry.js', 'module.exports = 1\n')
    put('app/x.ts', "import p from 'plain-pkg'\nvoid p\n")
    track()
    expect(importersOf('packages/plain/entry.js')).toEqual(['app/x.ts'])
  })

  it('reads the root and a subpath from an exports map', () => {
    put('packages/ex/package.json', JSON.stringify({ name: '@x/ex', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './sub': './dist/sub.js' } }))
    put('packages/ex/src/index.ts', 'export const i = 1\n')
    put('packages/ex/src/sub.ts', 'export const s = 1\n')
    put('app/x.ts', "import { i } from '@x/ex'\nimport { s } from '@x/ex/sub'\nvoid i\nvoid s\n")
    track()
    expect(importersOf('packages/ex/src/index.ts')).toEqual(['app/x.ts'])
    expect(importersOf('packages/ex/src/sub.ts')).toEqual(['app/x.ts'])
  })

  it('falls back to the source index when the package names no entry', () => {
    put('packages/bare/package.json', JSON.stringify({ name: 'bare-pkg' }))
    put('packages/bare/src/index.ts', 'export const b = 1\n')
    put('app/x.ts', "import { b } from 'bare-pkg'\nvoid b\n")
    track()
    expect(importersOf('packages/bare/src/index.ts')).toEqual(['app/x.ts'])
  })

  it('names the import as not traced when a build-folder entry has two possible sources', () => {
    put('packages/two/package.json', JSON.stringify({ name: 'two-pkg', main: './dist/index.js' }))
    put('packages/two/src/index.ts', 'export const t = 1\n')
    put('packages/two/index.ts', 'export const t2 = 1\n')
    put('app/x.ts', "import { t } from 'two-pkg'\nvoid t\n")
    track()
    expect(importersOf('packages/two/src/index.ts')).toEqual([])
    expect(noticeFor('packages/two/src/index.ts')).toContain('not traced')
    expect(noticeFor('packages/two/src/index.ts')).toContain('workspace')
  })

  it('names the import as not traced when no tracked file backs the entry', () => {
    put('packages/gone/package.json', JSON.stringify({ name: 'gone-pkg', main: './dist/index.js' }))
    put('app/x.ts', "import g from 'gone-pkg'\nvoid g\n")
    put('app/other.ts', 'export const o = 1\n')
    track()
    expect(noticeFor('app/other.ts')).toContain('workspace')
    const affected = computeAffected({ files: ['app/other.ts'], cwd: root })
    expect(affected.notTraced).toContain('workspace')
  })

  it('leaves an external package alone and adds no notice for it', () => {
    put('packages/utils/package.json', JSON.stringify({ name: '@sequelize/utils', main: './src/index.ts' }))
    put('packages/utils/src/index.ts', 'export const u = 1\n')
    put('app/x.ts', "import React from 'react'\nimport { u } from '@sequelize/utils'\nvoid React\nvoid u\n")
    track()
    expect(importersOf('packages/utils/src/index.ts')).toEqual(['app/x.ts'])
    expect(noticeFor('packages/utils/src/index.ts')).toBeNull()
  })

  it('ignores a package.json inside a dependency folder', () => {
    put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', main: 'index.js' }))
    put('node_modules/dep/index.js', 'module.exports = 1\n')
    put('app/x.ts', "import d from 'dep'\nvoid d\n")
    track()
    expect(importersOf('node_modules/dep/index.js')).toEqual([])
  })

  it('skips a broken package.json and one over the size cap without failing the build', () => {
    put('packages/broken/package.json', '{ "name": "broken-pkg", ')
    put('packages/broken/index.ts', 'export const b = 1\n')
    put('packages/huge/package.json', JSON.stringify({ name: 'huge-pkg', main: './index.ts', pad: 'x'.repeat(600 * 1024) }))
    put('packages/huge/index.ts', 'export const h = 1\n')
    put('packages/ok/package.json', JSON.stringify({ name: 'ok-pkg', main: './index.ts' }))
    put('packages/ok/index.ts', 'export const k = 1\n')
    put('app/x.ts', "import b from 'broken-pkg'\nimport h from 'huge-pkg'\nimport k from 'ok-pkg'\nvoid b\nvoid h\nvoid k\n")
    track()
    expect(importersOf('packages/ok/index.ts')).toEqual(['app/x.ts'])
    expect(importersOf('packages/huge/index.ts')).toEqual([])
    expect(importersOf('packages/broken/index.ts')).toEqual([])
  })
})

describe('paths and baseUrl of a tracked tsconfig', () => {
  it('resolves a paths alias and a baseUrl import', () => {
    put('web/tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'], '@exact': ['src/exact.ts'] } } }))
    put('web/src/lib/b.ts', 'export const b = 1\n')
    put('web/src/exact.ts', 'export const e = 1\n')
    put('web/src/main.ts', "import { b } from '@app/lib/b'\nimport { e } from '@exact'\nimport { b as b2 } from 'src/lib/b'\nvoid b\nvoid e\nvoid b2\n")
    track()
    expect(importersOf('web/src/lib/b.ts')).toEqual(['web/src/main.ts'])
    expect(importersOf('web/src/exact.ts')).toEqual(['web/src/main.ts'])
    expect(noticeFor('web/src/lib/b.ts')).toBeNull()
  })

  it('reads a config with comments and a trailing comma', () => {
    put('web/tsconfig.json', '{\n  // paths\n  "compilerOptions": { /* base */ "baseUrl": ".", "paths": { "~/*": ["src/*",], },\n  },\n}\n')
    put('web/src/c.ts', 'export const c = 1\n')
    put('web/src/main.ts', "import { c } from '~/c'\nvoid c\n")
    track()
    expect(importersOf('web/src/c.ts')).toEqual(['web/src/main.ts'])
  })

  it('follows extends for paths and for baseUrl', () => {
    put('tsconfig.base.json', JSON.stringify({ compilerOptions: { baseUrl: './shared', paths: { '#lib/*': ['lib/*'] } } }))
    put('web/tsconfig.json', JSON.stringify({ extends: '../tsconfig.base.json' }))
    put('shared/lib/d.ts', 'export const d = 1\n')
    put('web/src/main.ts', "import { d } from '#lib/d'\nvoid d\n")
    track()
    expect(importersOf('shared/lib/d.ts')).toEqual(['web/src/main.ts'])
  })

  it('ends a cycle in extends and skips an extends that leaves the project', () => {
    put('a/tsconfig.json', JSON.stringify({ extends: './tsconfig.other.json', compilerOptions: { baseUrl: '.' } }))
    put('a/tsconfig.other.json', JSON.stringify({ extends: './tsconfig.json' }))
    put('b/tsconfig.json', JSON.stringify({ extends: '../../outside.json', compilerOptions: { baseUrl: '.', paths: { '@b/*': ['src/*'] } } }))
    put('a/m.ts', 'export const m = 1\n')
    put('a/main.ts', "import { m } from 'm'\nvoid m\n")
    put('b/src/n.ts', 'export const n = 1\n')
    put('b/main.ts', "import { n } from '@b/n'\nvoid n\n")
    track()
    expect(importersOf('a/m.ts')).toEqual(['a/main.ts'])
    expect(importersOf('b/src/n.ts')).toEqual(['b/main.ts'])
  })

  it('still names an alias that no tsconfig resolves as not traced', () => {
    put('web/src/e.ts', 'export const e = 1\n')
    put('web/src/main.ts', "import { e } from '@/e'\nvoid e\n")
    track()
    expect(noticeFor('web/src/e.ts')).toContain('path-alias')
  })

  it('skips a broken tsconfig without failing the build', () => {
    put('web/tsconfig.json', '{ "compilerOptions": ')
    put('web/src/e.ts', 'export const e = 1\n')
    put('web/src/main.ts', "import { e } from '@/e'\nvoid e\n")
    track()
    expect(importersOf('web/src/e.ts')).toEqual([])
    expect(noticeFor('web/src/e.ts')).toContain('path-alias')
  })
})
