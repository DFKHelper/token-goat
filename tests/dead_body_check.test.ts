/** `dead` leaves out a function another body names and a Rust test function, and keeps one that only its own body or a comment names. Provenance: HAND-DERIVED. The fixtures are small projects whose names and attributes are written out below; Rust's `#[test]` and `#[cfg(test)]` rules are from https://doc.rust-lang.org/reference/attributes/testing.html. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { suspectsNamedInOtherBodies } from '../src/dead_body_check.js'
import { closeAllDbs } from '../src/db.js'
import { runDead } from '../src/graph_inspection.js'
import { indexFileSync } from '../src/parser.js'
import type { SymbolEntry } from '../src/parser_types.js'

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

function deadNames(stdout: string): string[] {
  return stdout.split('\n').filter((l) => l.includes('\t')).map((l) => l.split('\t')[0] as string).sort()
}

function sym(name: string, file: string, lineStart: number, lineEnd: number): SymbolEntry {
  return { filePath: file, name, kind: 'function', lineStart, lineEnd, body: '', docstring: '', parent: '' }
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-dead-body-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('dead looks in other bodies before it says a function is dead', () => {
  it('leaves out a name another body holds, keeps a name only a comment or its own body holds', () => {
    put('lib.ts', [
      'export function inString(): number { return 1 }',
      'export function commentOnly(): number { return 2 }',
      'export function selfOnly(n: number): number { return n > 0 ? 1 : n }',
      'export function holder(): string[] { return ["inString"] }',
      'export function other(): number {',
      '  // commentOnly is named here and nowhere else',
      '  /* selfOnly too */',
      '  return 3',
      '}',
      '',
    ].join('\n'))
    const r = run(() => runDead({}))
    expect(r.code, r.stderr).toBe(0)
    expect(deadNames(r.stdout)).toEqual(['commentOnly', 'holder', 'other', 'selfOnly'])
  })

  it('counts a Rust function marked as a test as a test', () => {
    put('src/lib.rs', [
      'pub fn orphan_helper() -> i32 { 1 }',
      '',
      '#[test]',
      'fn checks_something() { assert_eq!(1, 1); }',
      '',
      '#[cfg(test)]',
      'mod tests {',
      '    fn inside_test_module() {}',
      '}',
      '',
    ].join('\n'))
    const r = run(() => runDead({ excludeTests: true }))
    expect(r.code, r.stderr).toBe(0)
    expect(deadNames(r.stdout)).toEqual(['orphan_helper'])
    expect(r.stdout).toContain('hidden')
  })
})

describe('the body check reads each file once and only for suspects', () => {
  it('reads each file once however many suspects it holds, and nothing without suspects', () => {
    const a = [sym('s1', 'a.ts', 1, 1), sym('s2', 'a.ts', 2, 2), sym('s3', 'a.ts', 3, 3)]
    const b = [sym('user', 'b.ts', 1, 3)]
    const reads: string[] = []
    const files: Record<string, string[]> = { 'a.ts': ['function s1() {}', 'function s2() {}', 'function s3() {}'], 'b.ts': ['function user() {', '  return ["s2"]', '}'] }
    const read = (f: string): readonly string[] | null => { reads.push(f); return files[f] ?? null }
    const used = suspectsNamedInOtherBodies(a, [...a, ...b], read)
    expect(reads.sort()).toEqual(['a.ts', 'b.ts'])
    expect([...used].map((s) => s.name)).toEqual(['s2'])
    reads.length = 0
    expect(suspectsNamedInOtherBodies([], [...a, ...b], read).size).toBe(0)
    expect(reads).toEqual([])
  })
})
