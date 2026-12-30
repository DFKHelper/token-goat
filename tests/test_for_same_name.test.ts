/** test-for and coverage-gaps count a Rust #[cfg(test)] item of the same file as a test and name that file, and test-for skips a test file that only shares a name with the target unless it imports the target. Driven through the real commands against a real index. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCoverageGaps, runDead, runTestFor } from '../src/graph_commands.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

interface Run { code: number; stdout: string; stderr: string }

function capture(fn: () => number): Run {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk)
    return true
  })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk)
    return true
  })
  try {
    return { code: fn(), stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

describe('test-for and coverage-gaps on same-named code', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-test-for-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  // HAND-DERIVED: the source text is written here; #[cfg(test)] mod tests is the layout the Rust book gives for unit tests (https://doc.rust-lang.org/book/ch11-03-test-organization.html#the-tests-module-and-cfgtest).
  function index(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
      const p = normalizePath(join(root, name))
      writeFileSync(p, text)
      indexFileSync(p)
    }
  }

  function testFiles(target: string): string[] {
    const run = capture(() => runTestFor({ file: normalizePath(join(root, target)), json: true }))
    return (JSON.parse(run.stdout) as { items: Array<{ testFile: string }> }).items.map((i) => i.testFile)
  }

  const RUST_WITH_TESTS = 'pub fn judge478(x: i32) -> i32 { x + 1 }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn it_judges() {\n        assert_eq!(judge478(1), 2);\n    }\n}\n'

  it('test-for names a Rust file whose #[cfg(test)] module calls the function', () => {
    index({ 'judge.rs': RUST_WITH_TESTS })
    expect(testFiles('judge.rs')).toContain('judge.rs')
  })

  it('coverage-gaps does not list a Rust function a #[cfg(test)] module of its own file calls', () => {
    index({ 'judge.rs': RUST_WITH_TESTS + 'pub fn untested478(x: i32) -> i32 { x }\n' })
    const run = capture(() => runCoverageGaps({ json: true }))
    const names = (JSON.parse(run.stdout) as Array<{ name: string }>).map((g) => g.name)
    expect(names).toContain('untested478')
    expect(names).not.toContain('judge478')
  })

  it('test-for skips a TypeScript test with its own function of the same name', () => {
    index({
      'judge.rs': 'pub fn judge479(x: i32) -> i32 { x + 1 }\n',
      'other.test.ts': 'function judge479(n: number): number { return n }\nexport function testOther479() { return judge479(1) }\n',
    })
    expect(testFiles('judge.rs')).not.toContain('other.test.ts')
  })

  it('test-for skips a test file of another language family that only shares the name', () => {
    index({
      'judge.rs': 'pub fn judge480(x: i32) -> i32 { x + 1 }\n',
      'caller.test.ts': "declare const judge480: (n: number) => number\nexport function testCaller480() { return judge480(1) }\n",
    })
    expect(testFiles('judge.rs')).not.toContain('caller.test.ts')
  })

  it('test-for keeps a TypeScript test that imports the target, also when it defines a local of the same name', () => {
    index({
      'target.ts': 'export function judge481(n: number): number { return n + 1 }\n',
      'uses.test.ts': "import { judge481 as imported } from './target'\nfunction judge481(n: number): number { return imported(n) }\nexport function testUses481() { return judge481(1) }\n",
    })
    expect(testFiles('target.ts')).toContain('uses.test.ts')
  })

  it('dead says it checked nothing, and names the kinds present, for a project with no symbol of the scanned kind', () => {
    // HAND-DERIVED: a Java class with a method holds no `function` symbol, the kind dead scans by default.
    index({ 'Widget478.java': 'public class Widget478 {\n  int size478() { return 1; }\n}\n' })
    const run = capture(() => runDead({}))
    expect(run.code).toBe(0)
    expect(run.stderr).toMatch(/no symbol of kind function/i)
    expect(run.stderr).toContain('class')
  })

  it('dead stays quiet about kinds when symbols of the scanned kind exist', () => {
    index({ 'ok.ts': 'export function used482() { return 1 }\n' })
    const run = capture(() => runDead({}))
    expect(run.stderr).not.toMatch(/no symbol of kind/i)
  })
})
