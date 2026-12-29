/** Every spelling of a specifier that reaches a default-exporting file is resolved once, and a same-name default import is listed once. Provenance: HAND-DERIVED. The files are written by hand and indexed through the real parser; which lines use the function follows from the source text. The specifier forms follow the Node and TypeScript module resolution rules (https://www.typescriptlang.org/docs/handbook/modules/reference.html#extension-substitution and https://nodejs.org/api/modules.html#folders-as-modules). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
import { runRefs } from '../src/read_refs.js'
import { resetPermissionSourceCache } from '../src/rewrite_permission.js'

import { captureStdout } from './helpers/capture-stdout.js'

let root: string
let cfg: string
let cwdSpy: ReturnType<typeof vi.spyOn>
const saved: Record<string, string | undefined> = {}

function seed(rel: string, body: string): string {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
  return normalizePath(file)
}

function refs(spec: string, extra: { limit?: number; json?: boolean; callers?: boolean } = {}): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = runRefs({ spec, projectRoot: root, ...extra })
  })
  return { code, out }
}

/** The line of every row `refs` printed for `file`, as `path:line:` rows. */
function linesIn(out: string, file: string): number[] {
  const found: number[] = []
  for (const m of out.matchAll(new RegExp(`${file.replace(/[.]/g, '[.]')}:(\\d+):`, 'g'))) found.push(Number(m[1]))
  return found.sort((a, b) => a - b)
}

const BODY = 'export default function remark(x: number): number {\n  return x\n}\n'
const USER = (spec: string): string => `import md from '${spec}'\nexport function use(): number {\n  return md(1)\n}\n`

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defspell-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defspell-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.mkdirSync(path.join(root, '.git'))
  resetReadDenyCache()
  resetPermissionSourceCache()
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  resetReadDenyCache()
  resetPermissionSourceCache()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(cfg, { recursive: true, force: true })
})

describe('every spelling of a specifier that reaches the exporting file', () => {
  for (const [spec, importerRel] of [
    ['.', 'lib/remark/use.ts'],
    ['./', 'lib/remark/use.ts'],
    ['..', 'lib/remark/sub/use.ts'],
    ['./index', 'lib/remark/use.ts'],
    ['./remark', 'lib/use.ts'],
  ] as const) {
    it(`lists a user that writes '${spec}' for an index file`, () => {
      const def = seed('lib/remark/index.ts', BODY)
      seed(importerRel, USER(spec))
      const r = refs(`${def}::remark`)
      expect(r.code, r.out).toBe(0)
      expect(linesIn(r.out, path.posix.basename(importerRel))).toEqual([1, 3])
    })
  }

  it('lists a user that writes ./view.jsx for a .tsx file', () => {
    const def = seed('view.tsx', BODY)
    seed('app.ts', USER('./view.jsx'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.ts')).toEqual([1, 3])
  })

  it('lists a user that writes ./tool.mjs for tool.mjs', () => {
    const def = seed('tool.mjs', 'export default function remark(x) {\n  return x\n}\n')
    seed('app.mjs', USER('./tool.mjs'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.mjs')).toEqual([1, 3])
  })

  it('lists a user that writes ./index.mjs from a sibling of an index.mjs', () => {
    const def = seed('lib/pkg/index.mjs', 'export default function remark(x) {\n  return x\n}\n')
    seed('lib/pkg/use.mjs', USER('./index.mjs'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'use.mjs')).toEqual([1, 3])
  })

  it('does not list a specifier whose stem only contains the file name', () => {
    const def = seed('remark.ts', BODY)
    seed('remark-extra.ts', BODY.replace('remark', 'extra'))
    seed('app.ts', USER('./remark-extra'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.ts')).toEqual([])
  })

  it('does not list a lone dot written in a folder that has its own barrel file', () => {
    const def = seed('lib/remark/index.ts', BODY)
    seed('lib/other/index.ts', BODY.replace('remark', 'other'))
    seed('lib/other/use.ts', USER('.'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'use.ts')).toEqual([])
  })

  it('does not read a lone dot as the sibling file that shares the folder name', () => {
    const def = seed('lib/remark.ts', BODY)
    seed('lib/remark/index.ts', BODY.replace('remark', 'other'))
    seed('lib/remark/use.ts', USER('.'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'use.ts')).toEqual([])
  })

  it('does not list a package named like the folder', () => {
    const def = seed('lib/remark/index.ts', BODY)
    seed('lib/use.ts', USER('remark'))
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'use.ts')).toEqual([])
  })
})

