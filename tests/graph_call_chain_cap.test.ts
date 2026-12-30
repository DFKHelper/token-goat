/** Graph commands: call-chain shows module-scope callers and stops its walk at --top; impact names the file of each caller. Provenance: HAND-DERIVED. The fixtures are small TypeScript projects whose call sites follow from the source text alone; they are driven through real indexing and the real commands. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as GraphTraversalModule from '../src/graph_traversal.js'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallChain, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'

// A spy that still runs the real lookup: every node the walk expands asks it once, so its call count is the number of nodes visited.
vi.mock('../src/graph_traversal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof GraphTraversalModule>()
  return { ...actual, queryCallGraphCallers: vi.fn(actual.queryCallGraphCallers) }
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

/** `export function hub() {}` plus `n` functions, each calling it once. */
function putHub(hub: string, n: number): void {
  const lines = [`export function ${hub}(): number { return 1 }`]
  for (let i = 1; i <= n; i += 1) lines.push(`export function ${hub}Caller${i}(): number { return ${hub}() }`)
  put(`${hub}.ts`, lines.join('\n') + '\n')
}

function rows(stdout: string): string[] {
  return stdout.split('\n').filter((l) => l !== '')
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-chain-cap-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('call-chain shows callers that run at module scope', () => {
  it('a function called only at module scope names the file that calls it', () => {
    put('lib.ts', 'export function onlyTopFn(): number { return 1 }\n')
    put('main.ts', "import { onlyTopFn } from './lib'\nonlyTopFn()\n")
    const r = run(() => runCallChain({ symbol: 'onlyTopFn' }))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('(no callers')
    expect(rows(r.stdout)).toEqual(['onlyTopFn -> (module scope) main.ts'])
  })

  it('a function called at module scope and from a function lists both', () => {
    put('lib.ts', 'export function bothFn(): number { return 1 }\nexport function userFn(): number { return bothFn() }\n')
    put('main.ts', "import { bothFn } from './lib'\nbothFn()\n")
    const r = run(() => runCallChain({ symbol: 'bothFn' }))
    expect(r.code, r.stderr).toBe(0)
    expect(rows(r.stdout).sort()).toEqual(['bothFn -> (module scope) main.ts', 'bothFn -> userFn'])
  })

  it('--json carries the module-scope row in the chains', () => {
    put('lib.ts', 'export function jsonTopFn(): number { return 1 }\n')
    put('main.ts', "import { jsonTopFn } from './lib'\njsonTopFn()\n")
    const r = run(() => runCallChain({ symbol: 'jsonTopFn', json: true }))
    expect(r.code, r.stderr).toBe(0)
    expect((JSON.parse(r.stdout) as { chains: string[][] }).chains).toEqual([['jsonTopFn', '(module scope) main.ts']])
  })

  it('a function nothing calls still says so', () => {
    put('lib.ts', 'export function nobodyCallsFn(): number { return 1 }\n')
    const r = run(() => runCallChain({ symbol: 'nobodyCallsFn' }))
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout.trim()).toBe('nobodyCallsFn  (no callers)')
  })
})

describe('call-chain stops its walk at --top', () => {
  it.each([
    { callers: 2, shown: 2, cut: false },
    { callers: 3, shown: 3, cut: false },
    { callers: 4, shown: 3, cut: true },
  ])('a chain of $callers callers under --top 3 shows $shown and cut=$cut', ({ callers, shown, cut }) => {
    const hub = `capHub${callers}`
    putHub(hub, callers)
    const text = run(() => runCallChain({ symbol: hub, top: 3 }))
    expect(text.code, text.stderr).toBe(0)
    expect(rows(text.stdout)).toHaveLength(shown)
    if (cut) {
      expect(text.stderr).toContain('more exist')
      expect(text.stderr).toContain(`token-goat call-chain "${hub}" --top 6`)
      expect(text.stderr).not.toMatch(/\d+ (more|withheld|hidden)/)
    } else {
      expect(text.stderr).not.toContain('more exist')
    }
    const json = run(() => runCallChain({ symbol: hub, top: 3, json: true }))
    const parsed = JSON.parse(json.stdout) as { chains: string[][]; truncated?: boolean; top?: number }
    expect(parsed.chains).toHaveLength(shown)
    if (cut) expect(parsed).toMatchObject({ truncated: true, top: 3 })
    else expect(parsed.truncated).toBeUndefined()
    expect(parsed.chains.map((c) => c.join(' -> '))).toEqual(rows(text.stdout))
  })

  it('without --top the default cap is 20', () => {
    putHub('defaultCapHub', 25)
    const r = run(() => runCallChain({ symbol: 'defaultCapHub' }))
    expect(rows(r.stdout)).toHaveLength(20)
    expect(r.stderr).toContain('--top 40')
  })

  it('visits a bounded number of nodes however many callers exist', async () => {
    putHub('visitHub', 60)
    const traversal = await import('../src/graph_traversal.js')
    const spy = vi.mocked(traversal.queryCallGraphCallers)
    spy.mockClear()
    const r = run(() => runCallChain({ symbol: 'visitHub', top: 5 }))
    expect(rows(r.stdout)).toHaveLength(5)
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5 + 2)
  })

  it('a recursive cycle ends with its marker and no cut note', () => {
    put('cycle.ts', 'export function cycA(): number { return cycB() }\nexport function cycB(): number { return cycA() }\n')
    const r = run(() => runCallChain({ symbol: 'cycA', top: 3 }))
    expect(r.code, r.stderr).toBe(0)
    expect(rows(r.stdout)).toEqual(['cycA -> cycB -> (cycle:cycA)'])
    expect(r.stderr).not.toContain('more exist')
  })
})

describe('impact names the file of each caller', () => {
  it('two callers sharing a name in two files are told apart', () => {
    put('target.ts', 'export function sharedTarget(): number { return 1 }\n')
    put('a.ts', "import { sharedTarget } from './target'\nexport function sameName(): number { return sharedTarget() }\n")
    put('b.ts', "import { sharedTarget } from './target'\nexport function sameName(): number { return sharedTarget() }\n")
    const r = run(() => runImpact({ symbol: 'sharedTarget' }))
    expect(r.code, r.stderr).toBe(0)
    expect(rows(r.stdout).sort()).toEqual(['sameName\t(hops: 1)\ta.ts', 'sameName\t(hops: 1)\tb.ts'])
    const json = run(() => runImpact({ symbol: 'sharedTarget', json: true }))
    expect(JSON.parse(json.stdout)).toEqual([
      { symbol: 'sameName', hops: 1, file: 'a.ts' },
      { symbol: 'sameName', hops: 1, file: 'b.ts' },
    ])
  })
})
