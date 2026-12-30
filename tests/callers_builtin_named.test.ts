/** A project function named like a builtin (Python open, Rust format and write, Go copy, C++ pool.free) is recorded as called when its own file defines or imports the name, while a bare call to the builtin in a file that does neither stays unrecorded. Driven through the real parser, a real index and the real runCallers. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCallers } from '../src/graph_commands.js'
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

interface CallersJson { items: Array<{ caller: string; file: string }> }

describe('callers of a function named like a builtin', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-callers-builtin-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  // HAND-DERIVED: the source text is written here; the names are the entries of REF_NOISE_BY_LANG that the brief lists (open, format, write, copy, free), so the rows hit exactly the names the noise list drops.
  function index(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
      const p = normalizePath(join(root, name))
      writeFileSync(p, text)
      indexFileSync(p)
    }
  }

  function callers(def: string, name: string): string[] {
    const run = capture(() => runCallers({ symbol: `${normalizePath(join(root, def))}::${name}`, json: true }))
    if (run.stdout === '') return []
    return (JSON.parse(run.stdout) as CallersJson).items.map((i) => i.caller)
  }

  it('lists a Python caller of open in a file that defines open', () => {
    index({ 'io.py': 'def open(url, mode):\n    return url\n\ndef fetch478(url):\n    return open(url, 1)\n' })
    expect(callers('io.py', 'open')).toContain('fetch478')
  })

  it('lists a Python caller of open in a file that imports open from the project', () => {
    index({
      'io.py': 'def open(url, mode):\n    return url\n',
      'use.py': 'from io import open\n\ndef fetchImp478(url):\n    return open(url, 1)\n',
    })
    expect(callers('io.py', 'open')).toContain('fetchImp478')
  })

  it('leaves a bare call of the Python builtin open unrecorded in a file that neither defines nor imports it', () => {
    index({
      'io.py': 'def open(url, mode):\n    return url\n',
      'plain.py': 'def readIt478(path):\n    return open(path)\n',
    })
    expect(callers('io.py', 'open')).not.toContain('readIt478')
  })

  it('lists a Rust call_expression of format and write in a file that defines them', () => {
    index({ 'fmt.rs': 'pub fn format(x: i32) -> i32 { x }\npub fn write(a: i32) -> i32 { a }\npub fn go478() -> i32 { format(1) + write(2) }\n' })
    expect(callers('fmt.rs', 'format')).toContain('go478')
    expect(callers('fmt.rs', 'write')).toContain('go478')
  })

  it('still drops the Rust format! macro in a file that defines a function format', () => {
    index({ 'mac.rs': 'pub fn format(x: i32) -> i32 { x }\npub fn mac478() -> String { format!("x") }\n' })
    expect(callers('mac.rs', 'format')).not.toContain('mac478')
  })

  it('lists a Go caller of copy in a file that defines copy', () => {
    index({ 'cp.go': 'package main\n\nfunc copy(a int, b int) int { return a + b }\n\nfunc dup478() int { return copy(1, 2) }\n' })
    expect(callers('cp.go', 'copy')).toContain('dup478')
  })

  it('lists a C++ member call pool.free(p)', () => {
    index({
      'pool.cpp': 'struct Pool { void free(void* p) {} };\n\nvoid release478(Pool& pool, void* p) { pool.free(p); }\n',
    })
    expect(callers('pool.cpp', 'free')).toContain('release478')
  })
})
