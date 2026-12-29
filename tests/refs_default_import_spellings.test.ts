/** Every spelling of a specifier that reaches a default-exporting file is resolved once, and a same-name default import is listed once. Provenance: HAND-DERIVED. The files are written by hand and indexed through the real parser; which lines use the function follows from the source text. The specifier forms follow the Node and TypeScript module resolution rules (https://www.typescriptlang.org/docs/handbook/modules/reference.html#extension-substitution and https://nodejs.org/api/modules.html#folders-as-modules). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallers } from '../src/graph_commands.js'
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

describe('a default import under the exporting name', () => {
  const same = (): string => {
    const def = seed('remark.ts', BODY)
    seed('app.ts', "import remark from './remark'\nexport function render(): number {\n  return remark(1)\n}\n")
    return def
  }

  it('prints each use once in text and counts it once', () => {
    const def = same()
    const r = refs(`${def}::remark`)
    expect(r.code, r.out).toBe(0)
    expect(linesIn(r.out, 'app.ts')).toEqual([1, 3])
  })

  it('holds each file, line and column once in json, with the total', () => {
    const def = same()
    const r = refs(`${def}::remark`, { json: true })
    const parsed = JSON.parse(r.out) as { items: Array<{ line: number }>; truncated: boolean; totalCount: number }
    expect(parsed.items.map((i) => i.line)).toEqual([1, 3])
    expect(parsed.totalCount).toBe(2)
    expect(parsed.truncated).toBe(false)
  })

  it('says it cut the rows only when --limit is below the real count', () => {
    const def = same()
    const cut = JSON.parse(refs(`${def}::remark`, { json: true, limit: 1 }).out) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(cut.items.length).toBe(1)
    expect(cut.truncated).toBe(true)
    expect(cut.totalCount).toBe(2)
    const whole = JSON.parse(refs(`${def}::remark`, { json: true, limit: 2 }).out) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(whole.items.length).toBe(2)
    expect(whole.truncated).toBe(false)
  })

  it('lists the calling function once under callers and refs --callers', () => {
    const def = same()
    let code = -1
    const callers = captureStdout(() => {
      code = runCallers({ symbol: `${def}::remark`, json: true })
    })
    expect(code, callers).toBe(0)
    expect((callers.match(/"render"/g) ?? []).length).toBe(1)
    const grouped = refs(`${def}::remark`, { callers: true, json: true })
    expect((grouped.out.match(/"render"/g) ?? []).length).toBe(1)
  })

  it('does not call the callers list cut when it holds every row', () => {
    const def = same()
    let code = -1
    const out = captureStdout(() => {
      code = runCallers({ symbol: `${def}::remark`, json: true, limit: 5 })
    })
    expect(code, out).toBe(0)
    const parsed = JSON.parse(out) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(parsed.truncated).toBe(false)
    expect(parsed.totalCount).toBe(parsed.items.length)
  })
})

