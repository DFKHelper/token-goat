/** dead and types list the project's own declarations: rows under node_modules are counted, Go test-runner functions are entry points, and a long text list is cut after 100 rows. */
// Provenance: HAND-DERIVED for the fixtures. FORMAT-DERIVED for the Go entry-point rule: https://pkg.go.dev/cmd/go#hdr-Testing_flags and https://pkg.go.dev/testing ("TestXxx ... Xxx does not start with a lowercase letter"; Benchmark, Fuzz and Example follow the same rule).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runDead, runTypes } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'

let home: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function run(fn: () => number): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outW = process.stdout.write.bind(process.stdout)
  const errW = process.stderr.write.bind(process.stderr)
  process.stdout.write = ((c: string | Uint8Array) => ((stdout += String(c)), true)) as typeof process.stdout.write
  process.stderr.write = ((c: string | Uint8Array) => ((stderr += String(c)), true)) as typeof process.stderr.write
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    process.stdout.write = outW
    process.stderr.write = errW
  }
}

function put(rel: string, text: string): string {
  const full = path.join(home, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
  return full
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dead-own-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('rows held under node_modules are counted, not listed', () => {
  beforeEach(() => {
    put('src/own.ts', 'export function ownUnused(): number {\n  return 1\n}\n')
    put('node_modules/pkg/index.ts', 'export function vendorUnused(): number {\n  return 2\n}\n')
    put('src/shape.ts', 'export interface OwnShape {\n  a: number\n}\n')
    put('node_modules/pkg/shape.ts', 'export interface VendorShape {\n  a: number\n}\n')
  })

  it('dead lists the unused function of the project and counts the one in node_modules', () => {
    const r = run(() => runDead({}))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('ownUnused')
    expect(r.stdout).not.toContain('vendorUnused')
    expect(r.stderr).toContain('1 symbol in vendored or generated directories')
  })

  it('dead --json drops the vendored row and carries the count', () => {
    const r = run(() => runDead({ json: true }))
    const parsed = JSON.parse(r.stdout) as { items: Array<{ name: string }>; hiddenByIgnoredPath?: number }
    expect(parsed.items.map((i) => i.name)).toEqual(['ownUnused'])
    expect(parsed.hiddenByIgnoredPath).toBe(1)
  })

  it('types lists the project declaration and counts the one in node_modules', () => {
    const r = run(() => runTypes({}))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('OwnShape')
    expect(r.stdout).not.toContain('VendorShape')
    expect(r.stderr).toContain('1 type declaration in vendored or generated directories')
  })

  it('types --json carries the count, and a named node_modules file is still listed', () => {
    const json = run(() => runTypes({ json: true }))
    expect((JSON.parse(json.stdout) as { hiddenByIgnoredPath?: number }).hiddenByIgnoredPath).toBe(1)
    const named = run(() => runTypes({ file: path.join(home, 'node_modules/pkg/shape.ts') }))
    expect(named.stdout).toContain('VendorShape')
    expect(named.stderr).not.toContain('vendored or generated')
  })
})

describe('Go test-runner functions are entry points', () => {
  beforeEach(() => {
    put('x_test.go', [
      'package x',
      '',
      'func TestFoo(t *testing.T) {}',
      'func Test_snake(t *testing.T) {}',
      'func Test1(t *testing.T) {}',
      'func BenchmarkBar(b *testing.B) {}',
      'func FuzzBaz(f *testing.F) {}',
      'func ExampleQux() {}',
      'func TestMain(m *testing.M) {}',
      'func Testify() {}',
      'func helperUnused() {}',
      '',
    ].join('\n'))
    put('y.go', 'package x\n\nfunc TestOutsideTestFile() {}\n')
  })

  it('does not list the runner functions, and still lists Testify, a helper and a Test name outside a _test.go file', () => {
    const r = run(() => runDead({ json: true }))
    expect(r.code, r.stderr).toBe(0)
    const names = (JSON.parse(r.stdout) as { items: Array<{ name: string }> }).items.map((i) => i.name).sort()
    expect(names).toEqual(['Testify', 'TestOutsideTestFile', 'helperUnused'].sort())
  })
})

describe('a text list is cut after 100 rows', () => {
  beforeEach(() => {
    const lines: string[] = []
    for (let i = 0; i < 120; i++) lines.push(`export function unusedFn${String(i).padStart(3, '0')}(): number {\n  return ${i}\n}\n`)
    put('src/many.ts', lines.join('\n'))
  })

  it('shows 100 rows and one closing line with the full count and the flag', () => {
    const r = run(() => runDead({}))
    expect(r.code, r.stderr).toBe(0)
    const rows = r.stdout.split('\n').filter((l) => l.startsWith('unusedFn'))
    expect(rows).toHaveLength(100)
    expect(r.stdout).toContain('Showing 100 of 120 dead symbols; pass --top 120 to list them all.')
  })

  it('keeps the JSON whole', () => {
    const r = run(() => runDead({ json: true }))
    const parsed = JSON.parse(r.stdout) as { items: unknown[]; totalCount: number; truncated: boolean }
    expect(parsed.items).toHaveLength(120)
    expect(parsed.totalCount).toBe(120)
    expect(parsed.truncated).toBe(false)
  })

  it('shows exactly --top rows with no closing line when --top is given', () => {
    const r = run(() => runDead({ top: 110 }))
    expect(r.stdout.split('\n').filter((l) => l.startsWith('unusedFn'))).toHaveLength(110)
    expect(r.stdout).not.toContain('Showing')
  })
})
