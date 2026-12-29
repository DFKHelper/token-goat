/** `refs` and `callers` on a function used only through `import md from './remark'` listed no user. Provenance: HAND-DERIVED. The exporting and importing files are written by hand and indexed through the real parser; which lines use the function follows from the source text. The three export forms and `import def, { other }` are the ECMAScript module syntax (https://tc39.es/ecma262/#sec-exports and #sec-imports). */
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

function refs(spec: string, extra: { limit?: number } = {}): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = runRefs({ spec, projectRoot: root, ...extra })
  })
  return { code, out }
}

/** The `line` of every row `refs` printed for `file`, as `path:line:` rows. */
function linesIn(out: string, file: string): number[] {
  const found: number[] = []
  for (const m of out.matchAll(new RegExp(`${file.replace(/[.]/g, '[.]')}:(\\d+):`, 'g'))) found.push(Number(m[1]))
  return found.sort((a, b) => a - b)
}

const FORMS: Array<{ label: string; body: (typed: boolean) => string }> = [
  { label: 'export default function remark', body: (t) => `export default function remark(x${t ? ': string' : ''})${t ? ': string' : ''} {\n  return x\n}\n` },
  { label: 'export default remark', body: (t) => `function remark(x${t ? ': string' : ''})${t ? ': string' : ''} {\n  return x\n}\nexport default remark\n` },
  { label: 'export { remark as default }', body: (t) => `function remark(x${t ? ': string' : ''})${t ? ': string' : ''} {\n  return x\n}\nexport { remark as default }\n` },
]

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defimp-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defimp-cfg-')))
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR']) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = cfg
  process.env['CLAUDE_PROJECT_DIR'] = root
  fs.mkdirSync(path.join(root, '.git'))
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(vault/**)'] } }))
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

describe('a default import under another name', () => {
  for (const ext of ['ts', 'js'] as const) {
    const typed = ext === 'ts'
    for (const form of FORMS) {
      it(`lists the import and each use of the local name: ${form.label} in ${ext}`, () => {
        const def = seed(`remark.${ext}`, form.body(typed))
        seed(`app.${ext}`, `import md from './remark'\nexport function render(x${typed ? ': string' : ''}) {\n  const f = md\n  return md(x) + String(f)\n}\n`)
        const r = refs(`${def}::remark`)
        expect(r.code, r.out).toBe(0)
        expect(linesIn(r.out, `app.${ext}`)).toEqual([1, 3, 4])
      })
    }

    it(`follows the default import beside a named one in ${ext}`, () => {
      const def = seed(`remark.${ext}`, `export function other() {\n  return 1\n}\nexport default function remark(x${typed ? ': number' : ''}) {\n  return x\n}\n`)
      seed(`app.${ext}`, `import def, { other } from './remark'\nexport function render() {\n  return def(other())\n}\n`)
      const r = refs(`${def}::remark`)
      expect(r.code, r.out).toBe(0)
      expect(linesIn(r.out, `app.${ext}`)).toEqual([1, 3])
    })

    it(`leaves out a local that hides the name in ${ext}`, () => {
      const def = seed(`remark.${ext}`, `export default function remark(x${typed ? ': number' : ''}) {\n  return x\n}\n`)
      seed(
        `app.${ext}`,
        `import md from './remark'\nexport function top(x${typed ? ': number' : ''}) {\n  return md(x)\n}\nexport function shadowed(md${typed ? ': (n: number) => number' : ''}) {\n  return md(1)\n}\nexport function local(x${typed ? ': number' : ''}) {\n  const md = (n${typed ? ': number' : ''}) => n\n  return md(x)\n}\n`,
      )
      const r = refs(`${def}::remark`)
      expect(r.code, r.out).toBe(0)
      expect(linesIn(r.out, `app.${ext}`)).toEqual([1, 3])
    })
  }

  it('does not list a default import of a file whose default export is another function', () => {
    const def = seed('remark.ts', 'export function remark(x: number): number {\n  return x\n}\nexport default function other(x: number): number {\n  return x\n}\n')
    seed('app.ts', "import md from './remark'\nexport function render(): number {\n  return md(1)\n}\n")
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.ts')).toEqual([])
  })

  it('does not list a package import that shares the file name', () => {
    const def = seed('src/react.ts', 'export default function remark(x: number): number {\n  return x\n}\n')
    seed('src/app.ts', "import md from 'react'\nexport function render(): number {\n  return md(1)\n}\n")
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.ts')).toEqual([])
  })

  it('reads a specifier spelled with the compiled extension, from another folder', () => {
    const def = seed('src/lib/remark.ts', 'export default function remark(x: number): number {\n  return x\n}\n')
    seed('src/ui/app.ts', "import md from '../lib/remark.js'\nexport function render(): number {\n  return md(1)\n}\n")
    const r = refs(`${def}::remark`)
    expect(linesIn(r.out, 'app.ts')).toEqual([1, 3])
  })

  it('counts the rows it prints, is not truncated, and says so when --limit cuts them', () => {
    const def = seed('remark.ts', 'export default function remark(x: number): number {\n  return x\n}\n')
    seed('app.ts', "import md from './remark'\nexport function render(): number {\n  return md(1)\n}\n")
    let code = -1
    const out = captureStdout(() => {
      code = runRefs({ spec: `${def}::remark`, projectRoot: root, json: true })
    })
    expect(code, out).toBe(0)
    const parsed = JSON.parse(out) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(parsed.items.length).toBe(2)
    expect(parsed.truncated).toBe(false)
    expect(parsed.totalCount).toBe(2)
    const cut = captureStdout(() => {
      code = runRefs({ spec: `${def}::remark`, projectRoot: root, json: true, limit: 1 })
    })
    const parsedCut = JSON.parse(cut) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(parsedCut.items.length).toBe(1)
    expect(parsedCut.truncated).toBe(true)
    expect(parsedCut.totalCount).toBe(2)
  })

  it('shows a denied importer in no row and no count', () => {
    const def = seed('remark.ts', 'export default function remark(x: number): number {\n  return x\n}\n')
    seed('app.ts', "import md from './remark'\nexport function render(): number {\n  return md(1)\n}\n")
    seed('vault/secret.ts', "import md from '../remark'\nexport function hidden(): number {\n  return md(2)\n}\n")
    let code = -1
    const out = captureStdout(() => {
      code = runRefs({ spec: `${def}::remark`, projectRoot: root, json: true })
    })
    expect(code, out).toBe(0)
    const parsed = JSON.parse(out) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(out).not.toContain('secret')
    expect(out).not.toContain('hidden')
    expect(parsed.items.length).toBe(2)
    expect(parsed.totalCount).toBe(2)
    expect(parsed.truncated).toBe(false)
  })

  it('lists the importing function under callers and refs --callers', () => {
    const def = seed('remark.ts', 'export default function remark(x: number): number {\n  return x\n}\n')
    seed('app.ts', "import md from './remark'\nexport function render(): number {\n  return md(1)\n}\n")
    let code = -1
    const callers = captureStdout(() => {
      code = runCallers({ symbol: `${def}::remark` })
    })
    expect(code, callers).toBe(0)
    expect(callers).toContain('render')
    expect(callers).toContain('app.ts')
    const grouped = captureStdout(() => {
      code = runRefs({ spec: `${def}::remark`, projectRoot: root, callers: true })
    })
    expect(code, grouped).toBe(0)
    expect(grouped).toContain('render')
  })
})
