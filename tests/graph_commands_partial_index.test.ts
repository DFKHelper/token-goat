/** `callers`, `impact`, `call-chain` and `refs` say how much of the project the answer rests on when files are unindexed, and stay quiet when the index is complete. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCallChain, runCallers, runImpact } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { runRefs } from '../src/read_refs.js'
import { clearModuleCaches } from '../src/reset.js'

let root: string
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

function indexFiles(names: string[]): void {
  for (const n of names) indexFileSync(path.join(root, n), globalDbPath())
}

// FIXTURE HAND-DERIVED: four tracked .ts files; target() is defined in a.ts and called from b.ts and c.ts, d.ts is unrelated. Which of them get rows is chosen by the test, not read off the code under test.
beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-partial-graph-')))
  fs.writeFileSync(path.join(root, 'a.ts'), 'export function target(): number {\n  return 1\n}\n')
  fs.writeFileSync(path.join(root, 'b.ts'), "import { target } from './a'\nexport function useB(): number {\n  return target()\n}\n")
  fs.writeFileSync(path.join(root, 'c.ts'), "import { target } from './a'\nexport function useC(): number {\n  return target()\n}\n")
  fs.writeFileSync(path.join(root, 'd.ts'), 'export function lonely(): number {\n  return 4\n}\n')
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: root })
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
  clearModuleCaches()
})

const PARTIAL = 'indexed 3 of 4 files in this project, 1 not indexed; an empty result does not cover them. Run `token-goat index .` to add them'
const commands: Array<[string, () => number, () => number]> = [
  ['callers', () => runCallers({ symbol: 'target' }), () => runCallers({ symbol: 'target', json: true })],
  ['impact', () => runImpact({ symbol: 'target' }), () => runImpact({ symbol: 'target', json: true })],
  ['call-chain', () => runCallChain({ symbol: 'target' }), () => runCallChain({ symbol: 'target', json: true })],
  ['refs', () => runRefs({ spec: 'target' }), () => runRefs({ spec: 'target', json: true })],
]

describe('answers from a partly indexed project', () => {
  for (const [name, text, json] of commands) {
    it(`${name} prints the coverage line once beside a non-empty answer`, () => {
      indexFiles(['a.ts', 'b.ts', 'c.ts'])
      const r = run(text)
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('useB')
      expect(r.stderr.split(PARTIAL).length - 1).toBe(1)
      expect(r.stdout).not.toContain('indexed 3 of 4')
    })

    it(`${name} --json keeps stdout parseable and carries the coverage line`, () => {
      indexFiles(['a.ts', 'b.ts', 'c.ts'])
      const r = run(json)
      expect(r.code).toBe(0)
      const parsed: unknown = JSON.parse(r.stdout)
      if (Array.isArray(parsed)) {
        // impact answers with a bare array, which has no room for a field: its note goes to stderr.
        expect(name).toBe('impact')
        expect(r.stderr).toContain(PARTIAL)
      } else {
        expect((parsed as { indexCoverage?: string }).indexCoverage).toBe(PARTIAL)
      }
    })

    it(`${name} prints nothing about coverage on a complete index`, () => {
      indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
      const r = run(text)
      expect(r.code).toBe(0)
      expect(r.stdout + r.stderr).not.toContain('indexed ')
      const j = run(json)
      expect(j.stderr).not.toContain('indexed ')
      expect(j.stdout).not.toContain('indexCoverage')
    })
  }

  it('refs with two names prints the line once, not once per name', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts'])
    const r = run(() => runRefs({ spec: 'target,useB' }))
    expect(r.code).toBe(0)
    expect(r.stderr.split(PARTIAL).length - 1).toBe(1)
  })
})
