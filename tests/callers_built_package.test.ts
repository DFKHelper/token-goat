/** A TypeScript caller that imports a sibling package by name stays listed when the import resolves to that package's built .d.ts, while a call bound to another declaration in a .ts source file is still set aside. Driven through the real runCallers against a real index and the real TypeScript checker. */
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

describe('callers bound to a built package', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-callers-built-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  // HAND-DERIVED: a two-package layout written here; the package resolution (node_modules/<name>/package.json "types" -> lib/index.d.ts) is the documented Node/TypeScript package lookup, https://www.typescriptlang.org/docs/handbook/modules/reference.html#node_modules-package-lookups.
  function write(name: string, text: string, indexIt: boolean): void {
    const p = normalizePath(join(root, name))
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text)
    if (indexIt) indexFileSync(p)
  }

  function callers(def: string, name: string): string[] {
    const run = capture(() => runCallers({ symbol: `${normalizePath(join(root, def))}::${name}`, json: true }))
    if (run.stdout === '') return []
    return (JSON.parse(run.stdout) as CallersJson).items.map((i) => i.caller)
  }

  it('lists a caller whose import resolves to the built .d.ts of the defining package', () => {
    write('core/package.json', '{"name":"@wb478/core","version":"1.0.0"}\n', false)
    write('core/src/index.ts', 'export function wbBuilt478(): number { return 1 }\n', true)
    write('node_modules/@wb478/core/package.json', '{"name":"@wb478/core","version":"1.0.0","types":"lib/index.d.ts"}\n', false)
    write('node_modules/@wb478/core/lib/index.d.ts', 'export declare function wbBuilt478(): number;\n', false)
    write('app/src/use.ts', "import { wbBuilt478 } from '@wb478/core'\nexport function runBuilt478() { return wbBuilt478() }\n", true)
    expect(callers('core/src/index.ts', 'wbBuilt478')).toContain('runBuilt478')
  })

  it('still sets aside a caller bound to another declaration in a .ts source file', () => {
    write('core/src/index.ts', 'export function wbOther478(): number { return 1 }\n', true)
    write('app/src/other.ts', 'export function wbOther478(): number { return 2 }\n', true)
    write('app/src/use.ts', "import { wbOther478 } from './other'\nexport function runOther478() { return wbOther478() }\n", true)
    expect(callers('core/src/index.ts', 'wbOther478')).not.toContain('runOther478')
  })

  it('does not list a call of a TypeScript library method as a caller of a project function of the same name', () => {
    write('core/package.json', '{"name":"@wb478/core","version":"1.0.0"}\n', false)
    write('core/src/index.ts', 'export function map(): number { return 1 }\n', true)
    write('app/src/use.ts', 'export function runLibMap478() { return [1].map((x) => x) }\n', true)
    expect(callers('core/src/index.ts', 'map')).not.toContain('runLibMap478')
  })

  it('does not list a call bound to a .d.ts of a package with another name', () => {
    write('core/package.json', '{"name":"@wb478/core","version":"1.0.0"}\n', false)
    write('core/src/index.ts', 'export function read478(): number { return 1 }\n', true)
    write('node_modules/other/package.json', '{"name":"other","version":"1.0.0","types":"index.d.ts"}\n', false)
    write('node_modules/other/index.d.ts', 'export declare function read478(): number;\n', false)
    write('app/src/use.ts', "import { read478 } from 'other'\nexport function runOtherPkg478() { return read478() }\n", true)
    expect(callers('core/src/index.ts', 'read478')).not.toContain('runOtherPkg478')
  })

  it('does not match a definition with no package name above it to a third-party .d.ts', () => {
    write('core/src/index.ts', 'export function read479(): number { return 1 }\n', true)
    write('node_modules/other/package.json', '{"name":"other","version":"1.0.0","types":"index.d.ts"}\n', false)
    write('node_modules/other/index.d.ts', 'export declare function read479(): number;\n', false)
    write('app/src/use.ts', "import { read479 } from 'other'\nexport function runNoName479() { return read479() }\n", true)
    expect(callers('core/src/index.ts', 'read479')).not.toContain('runNoName479')
  })
})
