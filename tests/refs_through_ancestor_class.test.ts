/** A call made through an ancestor of an overriding method's class (a base-class-typed receiver, or an interface the class implements) reaches that override at runtime, so `refs` and the typed tier keep it. A `super.` call runs the ancestor's body and stays set aside. Provenance: HAND-DERIVED. Which class each call belongs to follows from the declared receiver types and the extends/implements clauses, independent of the code under test. The command test drives the real index path: indexFileSync writes the symbol and ref rows and runRefs queries them, with no mocks. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import type { RefEntry } from '../src/parser_types.js'
import { indexFileSync } from '../src/parser.js'
import { runRefs } from '../src/read_refs.js'
import { resolveTypedRefs, type ResolveTypedRefsInput } from '../src/ts_refs.js'

const BASE = ['export class BaseFilter {', '  compressBody(): string {', "    return ''", '  }', '', '  run(): string {', '    return this.compressBody()', '  }', '}', ''].join('\n')
const GO_FILTER = ["import { BaseFilter } from './base'", 'export class GoFilter extends BaseFilter {', '  compressBody(): string {', "    return 'go'", '  }', '}', ''].join('\n')
const MID = ["import { BaseFilter } from './base'", 'export class MidFilter extends BaseFilter {}', ''].join('\n')
const GO_VIA_MID = ["import { MidFilter } from './mid'", 'export class GoFilter extends MidFilter {', '  compressBody(): string {', "    return 'go'", '  }', '}', ''].join('\n')
const CALLER = ["import { BaseFilter } from './base'", 'export function useIt(f: BaseFilter): string {', '  return f.compressBody()', '}', ''].join('\n')
const RUNNER = ['export interface Runner {', '  run(): void', '}', ''].join('\n')
const IMPL = ["import { Runner } from './runner'", 'export class Impl implements Runner {', '  run(): void {', '  }', '}', ''].join('\n')
const CALL_RUNNER = ["import { Runner } from './runner'", 'export function go(r: Runner): void {', '  r.run()', '}', ''].join('\n')
const SUPER_BUILD = ["import { BaseFilter } from './base'", 'export class GoFilter extends BaseFilter {', '  compressBody(): string {', "    return super.compressBody() + 'go'", '  }', '}', ''].join('\n')
const OTHER = ["export class Other {", "  compressBody(): string {", "    return 'other'", '  }', '}', 'export function useOther(o: Other): string {', '  return o.compressBody()', '}', ''].join('\n')

function ref(filePath: string, line: number, col: number): RefEntry {
  return { filePath, name: 'compressBody', line, col, context: '' }
}

/** 0-based column of the first occurrence of `needle` on `line` (1-based) of `text`. */
function colOf(text: string, line: number, needle: string): number {
  const target = text.split('\n')[line - 1] ?? ''
  const idx = target.indexOf(needle)
  if (idx === -1) throw new Error(`'${needle}' not found on line ${line}: ${target}`)
  return idx
}

function writeAll(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
}

describe('resolveTypedRefs keeps a call that reaches an override through an ancestor', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ancestor-refs-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a base-class call and a base-typed parameter call to the overriding method', () => {
    writeAll(dir, { 'base.ts': BASE, 'build.ts': GO_FILTER, 'caller.ts': CALLER })
    const input: ResolveTypedRefsInput = {
      defFile: path.join(dir, 'build.ts'),
      defLineStart: 3,
      defLineEnd: 5,
      symbolName: 'compressBody',
      candidates: [
        ref(path.join(dir, 'base.ts'), 7, colOf(BASE, 7, 'this.compressBody')),
        ref(path.join(dir, 'caller.ts'), 3, colOf(CALLER, 3, 'f.compressBody')),
      ],
    }
    const result = resolveTypedRefs(input)
    expect(result).not.toBeNull()
    expect(result?.map((r) => path.basename(r.filePath)).sort()).toEqual(['base.ts', 'caller.ts'])
  })

  it('keeps the base-class call when the overriding class reaches the base through a middle class', () => {
    writeAll(dir, { 'base.ts': BASE, 'mid.ts': MID, 'build.ts': GO_VIA_MID })
    const input: ResolveTypedRefsInput = {
      defFile: path.join(dir, 'build.ts'),
      defLineStart: 3,
      defLineEnd: 5,
      symbolName: 'compressBody',
      candidates: [ref(path.join(dir, 'base.ts'), 7, colOf(BASE, 7, 'this.compressBody'))],
    }
    const result = resolveTypedRefs(input)
    expect(result?.map((r) => path.basename(r.filePath))).toEqual(['base.ts'])
  })

  it('keeps a call through an interface the overriding class implements', () => {
    writeAll(dir, { 'runner.ts': RUNNER, 'impl.ts': IMPL, 'call-runner.ts': CALL_RUNNER })
    const input: ResolveTypedRefsInput = {
      defFile: path.join(dir, 'impl.ts'),
      defLineStart: 3,
      defLineEnd: 4,
      symbolName: 'run',
      candidates: [{ filePath: path.join(dir, 'call-runner.ts'), name: 'run', line: 3, col: colOf(CALL_RUNNER, 3, 'r.run'), context: '' }],
    }
    const result = resolveTypedRefs(input)
    expect(result?.map((r) => path.basename(r.filePath))).toEqual(['call-runner.ts'])
  })

  it('drops a super call, which runs the base body and not the override', () => {
    writeAll(dir, { 'base.ts': BASE, 'build.ts': SUPER_BUILD })
    const input: ResolveTypedRefsInput = {
      defFile: path.join(dir, 'build.ts'),
      defLineStart: 3,
      defLineEnd: 5,
      symbolName: 'compressBody',
      candidates: [ref(path.join(dir, 'build.ts'), 4, colOf(SUPER_BUILD, 4, 'super.compressBody'))],
    }
    expect(resolveTypedRefs(input)).toEqual([])
  })
})

describe('refs lists calls made through a base class to an override, through the real index path', () => {
  const dirs: string[] = []

  afterEach(() => {
    closeAllDbs()
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  function project(extra: Record<string, string> = {}): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refs-ancestor-')))
    dirs.push(dir)
    const files: Record<string, string> = { 'base.ts': BASE, 'build.ts': GO_FILTER, 'caller.ts': CALLER, ...extra }
    writeAll(dir, files)
    for (const name of Object.keys(files)) indexFileSync(path.join(dir, name), globalDbPath())
    return dir
  }

  function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
    let stdout = ''
    let stderr = ''
    const origOut = process.stdout.write.bind(process.stdout)
    const origErr = process.stderr.write.bind(process.stderr)
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      stdout += String(chunk)
      return true
    }) as typeof process.stdout.write
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      stderr += String(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      return { code: fn(), stdout, stderr }
    } finally {
      process.stdout.write = origOut
      process.stderr.write = origErr
    }
  }

  it('lists the base-class call site and the base-typed caller for build.ts::GoFilter.compressBody', () => {
    const dir = project()
    const { code, stdout } = capture(() => runRefs({ spec: 'build.ts::GoFilter.compressBody', projectRoot: dir, json: true }))
    expect(code).toBe(0)
    const items = (JSON.parse(stdout) as { items: Array<{ filePath: string }> }).items
    expect(items.map((i) => path.basename(i.filePath)).sort()).toEqual(['base.ts', 'caller.ts'])
  })

  it('says on stderr how many reference rows it set aside and why', () => {
    const dir = project({ 'other.ts': OTHER })
    const { code, stderr } = capture(() => runRefs({ spec: 'build.ts::GoFilter.compressBody', projectRoot: dir, json: true }))
    expect(code).toBe(0)
    expect(stderr).toMatch(/1 reference row set aside for "compressBody": the type checker binds each call to another declaration of the same name/)
  })
})
