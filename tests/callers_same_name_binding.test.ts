/** A caller in a file that merely binds the definition's name (a require/import binding, a C prototype, a Rust method of its own type) stays listed; a caller in a file with a real second definition is set aside and counted in the note and in --json. Driven through the real runCallers against a real index. */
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

interface CallersJson {
  items: Array<{ caller: string; file: string }>
  setAside?: { rows: number; typed: number; sameFile: number; language: number }
}

describe('callers keep a file that only binds the name', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-callers-binding-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  // HAND-DERIVED: the source text is written here; the symbol kinds each shape indexes to were read off a real index run of these same files.
  function index(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
      const p = normalizePath(join(root, name))
      writeFileSync(p, text)
      indexFileSync(p)
    }
  }

  function callersJson(def: string, name: string): { run: Run; parsed: CallersJson } {
    const run = capture(() => runCallers({ symbol: `${normalizePath(join(root, def))}::${name}`, json: true }))
    return { run, parsed: JSON.parse(run.stdout) as CallersJson }
  }

  it('keeps a caller in a script that binds the name with require', () => {
    index({
      'lib.js': 'function wbReq426() { return 1 }\nmodule.exports = { wbReq426 }\n',
      'script.js': "const { wbReq426 } = require('./lib.js')\nfunction runIt() { wbReq426() }\n",
    })
    const { parsed } = callersJson('lib.js', 'wbReq426')
    expect(parsed.items.map((i) => i.caller)).toContain('runIt')
  })

  it('keeps a caller in a C file that repeats the prototype', () => {
    index({
      'impl.c': 'int wbProto426(int x) { return x }\n',
      'main.c': 'int wbProto426(int x);\nint useIt(void) { return wbProto426(1) }\n',
    })
    const { parsed } = callersJson('impl.c', 'wbProto426')
    expect(parsed.items.map((i) => i.caller)).toContain('useIt')
  })

  it('keeps a bare call in a Rust file whose own type has a method of that name, and drops the method call', () => {
    index({
      'free.rs': 'pub fn wb_rust426() {}\n',
      'own.rs': 'struct S;\nimpl S {\n    fn wb_rust426(&self) {}\n    fn go(&self) { wb_rust426() }\n}\n',
      'meth.rs': 'struct T;\nimpl T {\n    fn wb_rust426(&self) {}\n    fn go2(&self) { self.wb_rust426() }\n}\n',
    })
    const { parsed } = callersJson('free.rs', 'wb_rust426')
    expect(parsed.items.map((i) => i.caller)).toContain('go')
    expect(parsed.items.map((i) => i.caller)).not.toContain('go2')
    expect(parsed.setAside).toEqual({ rows: 1, typed: 0, sameFile: 1, language: 0 })
  })

  it('drops a caller in a file with a real second definition and counts it in the note and in --json', () => {
    index({
      'one.js': 'function wbDup426() { return 1 }\n',
      'two.js': 'function wbDup426() { return 2 }\nfunction localUse() { wbDup426() }\n',
      'three.js': 'function remoteUse() { wbDup426() }\n',
    })
    const { run, parsed } = callersJson('one.js', 'wbDup426')
    expect(parsed.items.map((i) => i.caller)).toEqual(['remoteUse'])
    expect(parsed.setAside).toEqual({ rows: 1, typed: 0, sameFile: 1, language: 0 })
    expect(run.stderr).toMatch(/1 reference row set aside for .*wbDup426/)
  })

  // HAND-DERIVED: three classes each with a method run; the callers bind by their receiver type, which the source text states.
  it('checks the rows against each of two same-named definitions in the named file and keeps the union', () => {
    index({
      'two.ts': 'export class WbOne491 { run(): number { return 1 } }\nexport class WbTwo491 { run(): number { return 2 } }\n',
      'three.ts': 'export class WbThree491 { run(): number { return 3 } }\n',
      'use.ts': "import { WbOne491, WbTwo491 } from './two'\nimport { WbThree491 } from './three'\nexport function useOne491() { return new WbOne491().run() }\nexport function useTwo491() { return new WbTwo491().run() }\nexport function useThree491() { return new WbThree491().run() }\n",
    })
    const { run, parsed } = callersJson('two.ts', 'run')
    expect(parsed.items.map((i) => i.caller).sort()).toEqual(['useOne491', 'useTwo491'])
    expect(parsed.setAside).toEqual({ rows: 1, typed: 1, sameFile: 0, language: 0 })
    expect(run.stderr).toMatch(/1 reference row set aside/)
  })

  it('finishes on a Rust file with many same-named methods and many calls', () => {
    const impls = Array.from({ length: 300 }, (_, i) => `struct S${i};\nimpl S${i} {\n    fn wbHostile426(&self) {}\n    fn go${i}(&self) { wbHostile426() }\n}\n`).join('')
    index({ 'free.rs': 'pub fn wbHostile426() {}\n', 'many.rs': impls })
    const { parsed } = callersJson('free.rs', 'wbHostile426')
    expect(parsed.items.length).toBeGreaterThanOrEqual(300)
  })
})
