/** `refs "file::name"` named a file with no symbol of that name and answered with every same-named reference in the project; `callers` refuses. Provenance: HAND-DERIVED. Each file is written by hand and indexed through the real parser; which file defines or re-exports a name follows from the source written here, worked out without the code. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallers } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function seed(rel: string, body: string): string {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
  return normalizePath(file)
}

function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true })
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsrefuse-')))
  fs.mkdirSync(path.join(root, '.git'))
  seed('impl.ts', 'export function closeWidget(id: number): number {\n  return id\n}\n')
  seed('use.ts', "import { closeWidget } from './impl'\nexport function useIt(): number {\n  return closeWidget(1)\n}\n")
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('refs file::name when the named file holds no symbol of that name', () => {
  it('refuses with the same words callers uses and exits 1', () => {
    const other = seed('other.ts', 'export function closeWidgets(): number {\n  return 2\n}\n')
    const callers = capture(() => runCallers({ symbol: `${other}::closeWidget` }))
    const refs = capture(() => runRefs({ spec: `${other}::closeWidget`, projectRoot: root }))
    expect(callers.code).toBe(1)
    expect(refs.code).toBe(1)
    expect(refs.stdout).toBe('')
    expect(refs.stderr).toBe(callers.stderr)
    expect(refs.stderr).toContain('closeWidget')
    expect(refs.stderr).toMatch(/not found in/)
  })

  it('still refuses in a file whose only star import is a namespace import', () => {
    const other = seed('other.ts', "import * as fs from 'node:fs'\nexport function closeWidgets(): boolean {\n  return fs.existsSync('.')\n}\n")
    const refs = capture(() => runRefs({ spec: `${other}::closeWidget`, projectRoot: root }))
    expect(refs.code).toBe(1)
    expect(refs.stderr).toMatch(/not found in/)
  })

  it('says the same under --json: nothing on stdout, the refusal on stderr, exit 1', () => {
    const other = seed('other.ts', 'export function closeWidgets(): number {\n  return 2\n}\n')
    const refs = capture(() => runRefs({ spec: `${other}::closeWidget`, projectRoot: root, json: true }))
    expect(refs.code).toBe(1)
    expect(refs.stdout).not.toContain('use.ts')
    expect(refs.stderr).toMatch(/not found in/)
  })

  it('refuses each name of a several-names call the file does not define', () => {
    const other = seed('other.ts', 'export function closeWidgets(): number {\n  return 2\n}\n')
    const refs = capture(() => runRefs({ spec: `${other}::closeWidget,closeWidgets`, projectRoot: root }))
    expect(refs.code).toBe(1)
    expect(refs.stderr).toMatch(/closeWidget.*not found in/s)
  })
})

describe('refs file::name keeps today\'s answer', () => {
  it('for a file that imports the name and re-exports it', () => {
    const barrel = seed('barrel.ts', "import { closeWidget } from './impl'\nexport { closeWidget }\n")
    const out = capture(() => runRefs({ spec: `${barrel}::closeWidget`, projectRoot: root }))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('use.ts')
  })

  it('for a file that re-exports the name with a from clause', () => {
    const barrel = seed('barrel2.ts', "export { closeWidget } from './impl'\n")
    const out = capture(() => runRefs({ spec: `${barrel}::closeWidget`, projectRoot: root }))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('use.ts')
  })

  it('for a file that is not indexed yet', () => {
    const file = path.join(root, 'fresh.ts')
    fs.writeFileSync(file, 'export const x = 1\n')
    const out = capture(() => runRefs({ spec: `${normalizePath(file)}::closeWidget`, projectRoot: root }))
    expect(out.stderr).not.toMatch(/closeWidget.*not found in/)
  })

  it('for a name with no file part', () => {
    const out = capture(() => runRefs({ spec: 'closeWidget', projectRoot: root }))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('use.ts')
  })

  it('for a file that defines the name', () => {
    const out = capture(() => runRefs({ spec: `${normalizePath(path.join(root, 'impl.ts'))}::closeWidget`, projectRoot: root }))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('use.ts')
  })

  it.each([
    ['a TypeScript export star', 'star.ts', "export * from './impl'\n"],
    ['a TypeScript namespace re-export', 'ns.ts', "export * as impl from './impl'\n"],
    ['a Python star import', 'star.py', 'from impl import *\n\n\ndef other():\n    return 1\n'],
    ['a Rust glob re-export', 'glob.rs', 'pub use impl::*;\n\npub fn other() -> i32 {\n    1\n}\n'],
    ['a Java wildcard import', 'Wild.java', 'import impl.*;\n\npublic class Wild {\n    public int other() {\n        return 1;\n    }\n}\n'],
  ])('for a file with a wildcard import or re-export: %s', (_label, rel, body) => {
    const barrel = seed(rel, body)
    const out = capture(() => runRefs({ spec: `${barrel}::closeWidget`, projectRoot: root }))
    expect(out.stderr).not.toMatch(/not found in/)
    expect(out.code).toBe(0)
  })

  it('for a re-exported name with a letter outside ASCII', () => {
    seed('cafe_impl.ts', 'export function caf\u00e9(): number {\n  return 1\n}\n')
    seed('cafe_use.ts', "import { caf\u00e9 } from './cafe_impl'\nexport const n = caf\u00e9()\n")
    const barrel = seed('cafe_barrel.ts', "export { caf\u00e9 } from './cafe_impl'\n")
    const out = capture(() => runRefs({ spec: `${barrel}::caf\u00e9`, projectRoot: root }))
    expect(out.stderr).not.toMatch(/not found in/)
  })

  it('for a name holding a hyphen that the file text holds', () => {
    const file = seed('hyphen.ts', "export const other = 1\n// the my-class rule lives in my-class.css\n")
    const out = capture(() => runRefs({ spec: `${file}::my-class`, projectRoot: root }))
    expect(out.stderr).not.toMatch(/not found in/)
  })

  it('and still refuses a misspelled name in a file with no wildcard, even one that holds a longer name', () => {
    const file = seed('plain.ts', 'export function closeWidgetsNow(): number {\n  return 3\n}\n')
    const out = capture(() => runRefs({ spec: `${file}::closeWidget`, projectRoot: root }))
    expect(out.code).toBe(1)
    expect(out.stderr).toMatch(/not found in/)
  })

  it('and stays linear on a hostile file', () => {
    const file = seed('hostile.ts', `export const other = 1\n// ${'export '.repeat(20000)}${' '.repeat(50000)}\n`)
    const out = capture(() => runRefs({ spec: `${file}::closeWidget`, projectRoot: root }))
    expect(out.code).toBe(1)
  })
})
