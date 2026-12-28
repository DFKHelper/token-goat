/** `refs NAME` looked the name up in every indexed project to decide whether its definition is unambiguous, so a second checkout that defines the same name turned the type check off and a call on an unrelated type (`Map.get`) came back as a reference. Provenance: HAND-DERIVED. `m.get(...)` on a `Map` is a call to the library method, not to the `get` function this project defines, by the TypeScript call-resolution rules. The test drives the real index path (indexFileSync, runRefs) with no mocks. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

import { captureStdout } from './helpers/capture-stdout.js'

let rootA: string
let rootB: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function seed(root: string, rel: string, body: string): void {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
}

function refsOut(spec: string): { code: number; out: string } {
  let code = -1
  const out = captureStdout(() => {
    code = runRefs({ spec, projectRoot: rootA })
  })
  return { code, out }
}

beforeEach(() => {
  rootA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refstyped-a-')))
  rootB = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refstyped-b-')))
  fs.mkdirSync(path.join(rootA, '.git'))
  fs.mkdirSync(path.join(rootB, '.git'))
  seed(rootA, 'getter.ts', 'export function get(id: number): number {\n  return id\n}\n')
  seed(rootA, 'real.ts', "import { get } from './getter'\nexport function realCaller(): number {\n  return get(1)\n}\n")
  seed(rootA, 'lookalike.ts', "export function mapCaller(m: Map<string, number>): number | undefined {\n  return m.get('k')\n}\n")
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(rootA)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(rootA, { recursive: true, force: true })
  fs.rmSync(rootB, { recursive: true, force: true })
})

describe('refs NAME keeps its type check when another project defines the same name', () => {
  it('control: with one project the call on an unrelated type is not listed', () => {
    const { code, out } = refsOut('get')
    expect(code, out).toBe(0)
    expect(out).toContain('realCaller')
    expect(out).not.toContain('mapCaller')
  })

  it('a second project defining get does not bring the unrelated call back', () => {
    seed(rootB, 'other.ts', 'export function get(): string {\n  return "x"\n}\n')
    const { code, out } = refsOut('get')
    expect(code, out).toBe(0)
    expect(out).toContain('realCaller')
    expect(out).not.toContain('mapCaller')
  })
})
