// Provenance: HAND-DERIVED (logic only) from the project-map brief: a plain browser script declares classes with no import, export or require, and a wrapped default export (`export default memo(Name)`) hides its name from the name-level export read. Each fixture is indexed through the production indexFileSync, never hand-inserted rows.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-baseline-script-'))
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

describe('buildProjectMap keeps the names of files whose exports cannot be read', () => {
  it('lists a class of a plain browser script that others use', () => {
    const root = indexProject({
      'widget.js': 'class WidgetPanel {\n  open() {\n    return 1\n  }\n}\n',
      'app.js': 'function boot() {\n  return new WidgetPanel().open()\n}\n',
    })
    expect(topFilesFor(root, 'WidgetPanel')).toEqual([normalizePath(path.join(root, 'widget.js'))])
  })

  it('lists a component exported through a wrapper call', () => {
    const root = indexProject({
      'panel.tsx': 'function PanelView(props: { n: number }) {\n  return props.n\n}\nexport default memo(PanelView)\n',
      'app.tsx': "import Panel from './panel'\nexport function boot() {\n  return PanelView(1) + Panel\n}\n",
    })
    expect(topFilesFor(root, 'PanelView')).toEqual([normalizePath(path.join(root, 'panel.tsx'))])
  })

  it('still hides a private helper of a module that exports two names', () => {
    const root = indexProject({
      'mod.ts':
        'function secretHelper(): number {\n  return 1\n}\nexport function alphaOne(): number {\n  return secretHelper()\n}\nexport function betaTwo(): number {\n  return 2\n}\n',
      'use.ts': 'export function consumer(): number {\n  return secretHelper() + alphaOne() + betaTwo()\n}\n',
    })
    expect(topFilesFor(root, 'secretHelper')).toEqual([])
    expect(topFilesFor(root, 'alphaOne')).toEqual([normalizePath(path.join(root, 'mod.ts'))])
  })

  it('does not take a word in a comment or a string for an export', () => {
    const root = indexProject({
      'mod.ts':
        "// import and export are words here\nconst note = 'export const fake = 1 and require(x)'\nfunction secretHelper(): number {\n  return 1\n}\nexport function alphaOne(): number {\n  return secretHelper()\n}\n",
      'use.ts': 'export function consumer(): number {\n  return secretHelper() + alphaOne()\n}\n',
    })
    expect(topFilesFor(root, 'secretHelper')).toEqual([])
  })
})
