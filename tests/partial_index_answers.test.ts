/** `dead` and `coverage-gaps` answer from rows, so a file the index never saw is invisible to them; they say how much of the project the answer rests on, and the coverage count does not call a changed or untracked file indexed. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runCoverageGaps } from '../src/graph_analysis.js'
import { runDead } from '../src/graph_inspection.js'
import { getFileIndexCoverage } from '../src/index_health.js'
import { indexFileSync } from '../src/parser.js'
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

// FIXTURE HAND-DERIVED: four tracked .ts files, each holding one unused function; which of them get rows is chosen here, not read off the code under test.
beforeEach(() => {
  clearModuleCaches()
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-partial-index-')))
  for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) fs.writeFileSync(path.join(root, f), `export function unused_${f.slice(0, 1)}(): number {\n  return 1\n}\n`)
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

const PARTIAL = 'indexed 2 of 4 files in this project, 2 not indexed; an empty result does not cover them. Run `token-goat index .` to add them'

describe('dead on a partial index', () => {
  it('prints the coverage line in text mode', () => {
    indexFiles(['a.ts', 'b.ts'])
    const r = run(() => runDead({}))
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).toContain(PARTIAL)
  })

  it('carries the coverage line in the JSON object', () => {
    indexFiles(['a.ts', 'b.ts'])
    const parsed = JSON.parse(run(() => runDead({ json: true })).stdout) as { indexCoverage?: string }
    expect(parsed.indexCoverage).toBe(PARTIAL)
  })

  it('prints nothing extra on a complete index', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const text = run(() => runDead({}))
    expect(text.stdout + text.stderr).not.toContain('indexed ')
    const parsed = JSON.parse(run(() => runDead({ json: true })).stdout) as Record<string, unknown>
    expect(parsed).not.toHaveProperty('indexCoverage')
  })
})

describe('coverage-gaps on a partial index', () => {
  it('keeps the bare array and puts the line on stderr', () => {
    indexFiles(['a.ts', 'b.ts'])
    const r = run(() => runCoverageGaps({ json: true }))
    expect(Array.isArray(JSON.parse(r.stdout))).toBe(true)
    expect(r.stderr).toContain(PARTIAL)
  })

  it('prints nothing extra on a complete index', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const r = run(() => runCoverageGaps({ json: true }))
    expect(r.stderr).not.toContain('indexed ')
  })
})

describe('getFileIndexCoverage', () => {
  it('does not count a file that changed since it was indexed', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const later = new Date(Date.now() + 60_000)
    fs.writeFileSync(path.join(root, 'a.ts'), 'export function unused_a(): number {\n  return 2\n}\n')
    fs.utimesSync(path.join(root, 'a.ts'), later, later)
    expect(getFileIndexCoverage(globalDbPath(), root)).toEqual({ indexedFiles: 3, eligibleFiles: 4 })
  })

  it('counts a new untracked file as eligible and not indexed', () => {
    indexFiles(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    fs.writeFileSync(path.join(root, 'e.ts'), 'export function unused_e(): number {\n  return 1\n}\n')
    expect(getFileIndexCoverage(globalDbPath(), root)).toEqual({ indexedFiles: 4, eligibleFiles: 5 })
  })

  it('uses a listing the caller already holds instead of asking git', () => {
    indexFiles(['a.ts', 'b.ts'])
    const files = [path.join(root, 'a.ts'), path.join(root, 'b.ts'), path.join(root, 'c.ts')]
    expect(getFileIndexCoverage(globalDbPath(), root, { files, timedOut: false })).toEqual({ indexedFiles: 2, eligibleFiles: 3 })
  })
})
