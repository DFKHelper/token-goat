/** A package entry that package.json names and that is tracked is always a target of an import by the package name, and the import graph says when it stopped reading config files at its cap. */
// Provenance: HAND-DERIVED. The package.json fields (`main`, `types`) follow https://nodejs.org/api/packages.html; the 300-file cap is the limit written in src/workspace_imports.ts.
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

function importersOf(file: string): string[] {
  const graph = buildImportGraph(root)
  return [...(graph.importedBy.get(path.join(root, file)) ?? [])].map((f) => path.relative(root, f).split(path.sep).join('/')).sort()
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-entry-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a package entry that is tracked itself', () => {
  it('is a target when another tracked file also matches the entry', () => {
    put('packages/p/package.json', JSON.stringify({ name: '@x/p', main: './lib/index.js' }))
    put('packages/p/lib/index.js', 'exports.p = 1\n')
    put('packages/p/src/index.js', 'exports.p = 1\n')
    put('packages/c/src/a.ts', "import { p } from '@x/p'\nexport const a = p\n")
    track()
    expect(importersOf('packages/p/lib/index.js')).toEqual(['packages/c/src/a.ts'])
  })

  it('still has no target when the entry is not tracked and two source files match', () => {
    put('packages/p/package.json', JSON.stringify({ name: '@x/p', main: './lib/index.js' }))
    put('packages/p/src/index.js', 'exports.p = 1\n')
    put('packages/p/index.js', 'exports.p = 1\n')
    put('packages/c/src/a.ts', "import { p } from '@x/p'\nexport const a = p\n")
    track()
    expect(importersOf('packages/p/src/index.js')).toEqual([])
    expect(importersOf('packages/p/index.js')).toEqual([])
  })
})

describe('config files past the read cap', () => {
  function manyPackages(count: number): void {
    for (let i = 0; i < count; i++) put(`pkgs/p${String(i).padStart(3, '0')}/package.json`, JSON.stringify({ name: `p${i}`, main: './index.js' }))
    put('pkgs/p000/index.js', 'exports.x = 1\n')
    put('app/a.ts', "import { x } from 'p0'\nexport const a = x\n")
    put('app/b.ts', 'export const b = 1\n')
  }

  it('names the unread config files in the not-traced note of importers and of affected', () => {
    manyPackages(320)
    track()
    const note = untracedNoticeFor(buildImportGraph(root), path.join(root, 'app/b.ts'))
    expect(note).toMatch(/config files past the 300th/)
    const affected = computeAffected({ files: ['app/b.ts'], cwd: root })
    expect(affected.notTraced).toMatch(/config files past the 300th/)
  })

  it('says nothing about the cap when every config file was read', () => {
    manyPackages(20)
    track()
    expect(untracedNoticeFor(buildImportGraph(root), path.join(root, 'app/b.ts'))).toBeNull()
    expect(computeAffected({ files: ['app/b.ts'], cwd: root }).notTraced).toBeUndefined()
  })
})
