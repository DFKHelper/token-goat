/** test-for finds the tests of a Python file through the import graph, builds that graph once, and names an untraced language when it finds nothing. Provenance: HAND-DERIVED. The projects are written out below; Python's import rule (an absolute dotted module is a/b.py, a leading dot is the importing file's own folder) is from https://docs.python.org/3/reference/import.html. */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ImportGraphModule from '../src/import_graph.js'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { runTestFor } from '../src/graph_analysis.js'
import { buildImportGraph } from '../src/import_graph.js'
import { indexFileSync } from '../src/parser.js'

// A spy that still builds the real graph: its call count is the number of graphs built.
vi.mock('../src/import_graph.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ImportGraphModule>()
  return { ...actual, buildImportGraph: vi.fn(actual.buildImportGraph) }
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
}

function indexAndTrack(rels: string[]): void {
  for (const rel of rels) indexFileSync(path.join(home, rel), globalDbPath())
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: home, stdio: 'ignore' }) }
  git('init')
  git('add', '-A')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-m', 'x')
}

function testFiles(stdout: string): string[] {
  return stdout.split('\n').filter((l) => l !== '' && !l.startsWith(' ')).sort()
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-testfor-graph-')))
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(home)
  vi.mocked(buildImportGraph).mockClear()
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('test-for follows Python imports', () => {
  beforeEach(() => {
    put('package.json', '{}')
    put('pkg/__init__.py', '')
    put('pkg/core.py', 'def shared_name():\n    return 1\n')
    put('other/__init__.py', '')
    put('other/dup.py', 'def shared_name():\n    return 2\n')
    put('tests/test_abs.py', 'from pkg.core import shared_name\n\n\ndef test_abs():\n    shared_name()\n')
    put('pkg/test_rel.py', 'from .core import shared_name\n\n\ndef test_rel():\n    shared_name()\n')
    put('tests/test_unrelated.py', 'from other.dup import shared_name\n\n\ndef test_unrelated():\n    shared_name()\n')
    put('go/util.go', 'package util\n\nfunc GoOnly() int { return 1 }\n')
    put('lonely.py', 'def lonely_fn():\n    return 3\n')
    indexAndTrack(['pkg/core.py', 'other/dup.py', 'tests/test_abs.py', 'pkg/test_rel.py', 'tests/test_unrelated.py', 'go/util.go', 'lonely.py'])
  })

  it('lists the tests that import the file by an absolute or a relative module, and not a same-named file elsewhere', () => {
    const r = run(() => runTestFor({ file: path.join(home, 'pkg/core.py') }))
    expect(r.code, r.stderr).toBe(0)
    expect(testFiles(r.stdout)).toEqual(['pkg/test_rel.py', 'tests/test_abs.py'])
  })

  it('builds the import graph once however many test files it weighs', () => {
    run(() => runTestFor({ file: path.join(home, 'pkg/core.py') }))
    expect(vi.mocked(buildImportGraph)).toHaveBeenCalledTimes(1)
  })

  it('names the untraced language when a file in it has no tests', () => {
    const r = run(() => runTestFor({ file: path.join(home, 'go/util.go') }))
    expect(r.stdout).toContain('No test files found')
    expect(r.stdout).toContain('not traced: go imports are not traced')
  })

  it('says only that nothing was found for a traced file with no tests', () => {
    const r = run(() => runTestFor({ file: path.join(home, 'lonely.py') }))
    expect(r.stdout).toContain('No test files found')
    expect(r.stdout).not.toContain('not traced')
  })
})
