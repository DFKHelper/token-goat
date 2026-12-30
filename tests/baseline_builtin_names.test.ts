// Provenance: HAND-DERIVED (logic only) from the project-map brief: a call `items.splice(0, 1)` records a ref named splice, which the ranking credits to the project's own symbol of that name. Each fixture is indexed through the production indexFileSync, never hand-inserted rows.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildProjectMap } from '../src/baseline.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

/** Write each file under a fresh root, index each one through the production indexer, and return the root. */
function indexProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-baseline-builtin-'))
  roots.push(root)
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    indexFileSync(normalizePath(p))
  }
  return root
}

/** The top-list entries for `name` in a project, as the file each one was defined in. */
function topFilesFor(root: string, name: string): string[] {
  return buildProjectMap(root)
    .topSymbols.filter((s) => s.name === name)
    .map((s) => s.filePath)
}

const CALLERS =
  'export function consumer(items: number[]): number {\n  items.splice(0, 1)\n  items.splice(1, 1)\n  return items.length\n}\n'

describe('buildProjectMap leaves built-in method names out of the top list', () => {
  it('leaves out an own function named as an array method', () => {
    const root = indexProject({
      'lib.ts': 'export function splice(a: string): string {\n  return a\n}\n',
      'use.ts': CALLERS,
    })
    const names = buildProjectMap(root).topSymbols.map((s) => s.name)
    expect(names).toContain('consumer')
    expect(names).not.toContain('splice')
  })

  it('keeps a project function with an ordinary name', () => {
    const root = indexProject({
      'lib.ts': 'export function spliceRows(a: string): string {\n  return a\n}\n',
      'use.ts': 'export function consumer(): string {\n  return spliceRows("a") + spliceRows("b")\n}\n',
    })
    expect(topFilesFor(root, 'spliceRows')).toEqual([normalizePath(path.join(root, 'lib.ts'))])
  })

  it('keeps a class even when its name is on the list', () => {
    const root = indexProject({
      'lib.ts': 'export class test {\n  run(): number {\n    return 1\n  }\n}\n',
      'use.ts': 'export function consumer(): number {\n  return new test().run() + new test().run()\n}\n',
    })
    expect(topFilesFor(root, 'test')).toEqual([normalizePath(path.join(root, 'lib.ts'))])
  })

  it('keeps a same-named definition of another language', () => {
    const root = indexProject({
      'lib.rs': 'pub fn splice(a: i32) -> i32 {\n  a\n}\n',
      'use.rs': 'pub fn consumer() -> i32 {\n  splice(1) + splice(2)\n}\n',
    })
    expect(topFilesFor(root, 'splice')).toEqual([normalizePath(path.join(root, 'lib.rs'))])
  })
})
