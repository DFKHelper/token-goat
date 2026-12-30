/** dead, coverage-gaps, test-for, call-chain and impact called a function dead, untested or unreached when its only user imports it as the default under another name. Provenance: HAND-DERIVED. The files are written by hand and indexed through the real parser; which function uses which follows from the source text. The default-import syntax is the ECMAScript module syntax (https://tc39.es/ecma262/#sec-imports). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { createDefaultImportIndex } from '../src/default_import_refs.js'
import { runCoverageGaps, runTestFor } from '../src/graph_analysis.js'
import { runCallChain, runImpact } from '../src/graph_commands.js'
import { runDead } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { resetReadDenyCache } from '../src/read_deny.js'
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

function run(fn: () => number): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = fn()
  })
  return { code, out }
}

const BODY = 'export default function remark(x: number): number {\n  return x\n}\n'
const USER = "import md from './remark'\nexport function render(): number {\n  return md(1)\n}\n"
const TEST_USER = "import md from './remark'\nexport function testRemark(): number {\n  return md(1)\n}\n"

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defuse-')))
  cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-defuse-cfg-')))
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

describe('dead code and a default import under another name', () => {
  it('does not call the function dead when another file imports it as md', () => {
    seed('remark.ts', BODY)
    seed('app.ts', USER)
    const r = run(() => runDead({ json: true }))
    expect(r.out).not.toContain('remark.ts')
  })

  it('still calls a function with no user dead', () => {
    seed('remark.ts', BODY)
    const r = run(() => runDead({ json: true }))
    expect(r.out).toContain('remark.ts')
  })

  it('still calls the function dead when the importer takes another default export', () => {
    seed('remark.ts', 'export function remark(x: number): number {\n  return x\n}\nexport default function other(x: number): number {\n  return x\n}\n')
    seed('app.ts', USER)
    const r = run(() => runDead({ json: true }))
    expect(r.out).toContain('remark.ts')
  })

  it('still calls the function dead when its only user is in a denied file', () => {
    seed('remark.ts', BODY)
    seed('vault/secret.ts', "import md from '../remark'\nexport function hidden(): number {\n  return md(2)\n}\n")
    const r = run(() => runDead({ json: true }))
    expect(r.out).toContain('remark.ts')
    expect(r.out).not.toContain('secret')
  })
})

describe('test coverage and a default import under another name', () => {
  it('does not list the function as a coverage gap when a test imports it as md', () => {
    seed('remark.ts', BODY)
    seed('remark.test.ts', TEST_USER)
    const r = run(() => runCoverageGaps({ json: true }))
    expect(r.out).not.toMatch(/remark\.ts"/)
  })

  it('still lists a function no test uses', () => {
    seed('remark.ts', BODY)
    seed('app.ts', USER)
    const r = run(() => runCoverageGaps({ json: true }))
    expect(r.out).toMatch(/remark\.ts"/)
  })

  it('names the test file for the exporting file', () => {
    const def = seed('remark.ts', BODY)
    seed('remark.test.ts', TEST_USER)
    const r = run(() => runTestFor({ file: def, json: true }))
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('remark.test.ts')
    expect(r.out).toContain('testRemark')
  })
})

describe('the default-import index of a whole scan', () => {
  it('reads a file only when a marker row reaches it, and once', () => {
    const reached = seed('remark.ts', BODY)
    const unreached = seed('lonely.ts', 'export default function lonely(): number {\n  return 1\n}\n')
    seed('app.ts', USER)
    const reads: string[] = []
    const index = createDefaultImportIndex((file) => {
      reads.push(file)
      return fs.readFileSync(file, 'utf8')
    }, { rootDir: root })
    expect(index.refsFor('lonely', unreached)).toEqual([])
    expect(reads).toEqual([])
    expect(index.refsFor('remark', reached).map((r) => r.line)).toEqual([1, 3])
    expect(index.refsFor('remark', reached).length).toBe(2)
    expect(index.refsFor('other', reached)).toEqual([])
    expect(reads).toEqual([reached])
  })
})

describe('call chain and impact and a default import under another name', () => {
  it('walks from the function to the file that imports it as md', () => {
    const def = seed('remark.ts', BODY)
    seed('app.ts', USER)
    const r = run(() => runCallChain({ symbol: `${def}::remark`, json: true }))
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('render')
  })

  it('counts the function that imports it as md in the impact', () => {
    const def = seed('remark.ts', BODY)
    seed('app.ts', USER)
    const r = run(() => runImpact({ symbol: `${def}::remark`, json: true }))
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain('render')
  })

  it('leaves out a denied file that imports it as md', () => {
    const def = seed('remark.ts', BODY)
    seed('vault/secret.ts', "import md from '../remark'\nexport function hidden(): number {\n  return md(2)\n}\n")
    const r = run(() => runImpact({ symbol: `${def}::remark`, json: true }))
    expect(r.out).not.toContain('hidden')
    expect(r.out).not.toContain('secret')
  })

  it('finds no caller for a function with no user', () => {
    const def = seed('remark.ts', BODY)
    seed('app.ts', 'export function render(): number {\n  return 1\n}\n')
    const r = run(() => runImpact({ symbol: `${def}::remark`, json: true }))
    expect(r.out).not.toContain('render')
  })
})
