/** A miss on a symbol name prints each `Did you mean` candidate on its own line, in `refs`, `callers`, `impact` and `call-chain`, and a name read off a file cannot forge a line. Fixture provenance: HAND-DERIVED (one small TypeScript file written here; the near name is one character from the typed one). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runCallChain, runCallers, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'
import { unknownSymbolSuggestion } from '../src/read_suggest.js'

let root: string
let origCwd: string

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-unknown-sym-')))
  origCwd = process.cwd()
  process.chdir(root)
  const file = join(root, 'src', 'totals.ts')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, 'export function computeTotal(): number {\n  return 1\n}\n', 'utf-8')
  indexFileSync(normalizePath(file))
})

afterAll(() => {
  process.chdir(origCwd)
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function stderrOf(fn: () => number): string {
  let err = ''
  const origErr = process.stderr.write.bind(process.stderr)
  const origOut = process.stdout.write.bind(process.stdout)
  process.stderr.write = ((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    expect(fn()).toBe(1)
  } finally {
    process.stderr.write = origErr
    process.stdout.write = origOut
  }
  return err
}

describe('unknown-symbol suggestions are separate lines', () => {
  const runs: Array<[string, () => number]> = [
    ['refs', () => runRefs({ spec: 'computeTotl', projectRoot: root })],
    ['callers', () => runCallers({ symbol: 'computeTotl' })],
    ['impact', () => runImpact({ symbol: 'computeTotl' })],
    ['call-chain', () => runCallChain({ symbol: 'computeTotl' })],
  ]
  for (const [name, run] of runs) {
    it(`${name} prints no literal backslash-n before the candidates`, () => {
      const err = stderrOf(run)
      expect(err).toContain('computeTotal')
      expect(err).not.toContain('\\n')
      expect(err.split('\n').some((l) => l.trim().startsWith('- ') && l.includes('computeTotal'))).toBe(true)
    })
  }

  it('returns the candidates as lines the caller escapes one by one', () => {
    const lines = unknownSymbolSuggestion('computeTotl', root)
    expect(Array.isArray(lines)).toBe(true)
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) expect(l).not.toContain('\n')
  })
})
