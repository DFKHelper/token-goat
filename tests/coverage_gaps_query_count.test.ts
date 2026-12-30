/** coverage-gaps asks the index about each distinct function name once, and the list it prints does not change. */
// Provenance: HAND-DERIVED. The expected gap list is worked out from the fixture files below (a name with a test reference is covered, one with none is a gap); the query count is the number of distinct candidate names.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCoverageGaps } from '../src/graph_analysis.js'
import * as indexReader from '../src/index_reader.js'
import { indexFileSync } from '../src/parser.js'

vi.mock('../src/index_reader.js', async (importOriginal) => {
  const real = await importOriginal<typeof indexReader>()
  return { ...real, queryRefs: vi.fn(real.queryRefs), countRefsByFile: vi.fn(real.countRefsByFile) }
})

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

function put(rel: string, text: string): void {
  const full = path.join(home, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  indexFileSync(full, globalDbPath())
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-covgaps-count-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
  vi.mocked(indexReader.queryRefs).mockClear()
  vi.mocked(indexReader.countRefsByFile).mockClear()
  put('src/a.ts', 'export function sharedNameQ9(): number { return 1 }\nexport function noRefFnQ9(): number { return 2 }\n')
  put('src/b.ts', 'export function sharedNameQ9(): number { return 3 }\nexport function testOnlyFnQ9(): number { return 4 }\n')
  put('src/lib.rs', 'pub fn rustGapFnQ9() -> i32 { 1 }\n#[test]\nfn rust_test_fn_q9() { assert_eq!(1, 1); }\n')
  put('tests/a.test.ts', "import { sharedNameQ9, testOnlyFnQ9 } from '../src/a.js'\nexport const t = [sharedNameQ9(), testOnlyFnQ9()]\n")
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('coverage-gaps reference queries', () => {
  it('lists the same gaps: a duplicated name with a test reference is covered, one with none is a gap', () => {
    const { code, stdout } = run(() => runCoverageGaps({ json: true, includePrivate: true }))
    expect(code).toBe(0)
    const names = (JSON.parse(stdout) as Array<{ name: string }>).map((g) => g.name).sort()
    expect(names).toEqual(['noRefFnQ9', 'rustGapFnQ9', 'rust_test_fn_q9'])
  })

  it('asks the index once per distinct name, not once per symbol', () => {
    const { code, stdout } = run(() => runCoverageGaps({ json: true, includePrivate: true }))
    expect(code).toBe(0)
    const candidates = new Set(['sharedNameQ9', 'noRefFnQ9', 'testOnlyFnQ9', 'rustGapFnQ9', 'rust_test_fn_q9'])
    const asked = [...vi.mocked(indexReader.queryRefs).mock.calls, ...vi.mocked(indexReader.countRefsByFile).mock.calls].map((c) => (c[0] as { name: string }).name)
    expect(asked.length).toBe(new Set(asked).size)
    expect(new Set(asked)).toEqual(candidates)
    expect(stdout.length).toBeGreaterThan(0)
  })
})
