/** Callers are set aside, and counted, when they sit in a language that cannot call the definition. Provenance: HAND-DERIVED, from the brief's rule (typescript and javascript share a family, C and go/python/rust/cpp may call each other, every other pair is set aside), computed independently of the code. */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runCallers } from '../src/graph_commands.js'
import { filterRefsForSymbol } from '../src/graph_traversal.js'
import type { TypedSetAside } from '../src/ts_refs.js'
import { languagesInteroperate } from '../src/language_specs.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

interface CallersJson {
  items: Array<{ caller: string; file: string }>
  setAside?: { rows: number; typed: number; sameFile: number; language: number }
}

describe('callers across languages', () => {
  let root: string
  let cwdSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tg-callers-lang-'))
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
  })

  afterEach(() => {
    cwdSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  function callersOf(def: string, name: string, files: Record<string, string>): { parsed: CallersJson; stderr: string } {
    for (const [file, text] of Object.entries(files)) {
      const p = normalizePath(join(root, file))
      writeFileSync(p, text)
      indexFileSync(p)
    }
    let stdout = ''
    let stderr = ''
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true })
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true })
    try {
      runCallers({ symbol: `${normalizePath(join(root, def))}::${name}`, json: true })
    } finally {
      outSpy.mockRestore()
      errSpy.mockRestore()
    }
    return { parsed: stdout === '' ? { items: [] } : (JSON.parse(stdout) as CallersJson), stderr }
  }

  it('sets aside a TypeScript call of a Go function of the same name and counts it', () => {
    const { parsed, stderr } = callersOf('lib.go', 'wbRead426', {
      'lib.go': 'package lib\nfunc wbRead426() int { return 1 }\n',
      'use.ts': 'export function tsUse() { return wbRead426() }\n',
      'use.go': 'package lib\nfunc goUse() int { return wbRead426() }\n',
    })
    expect(parsed.items.map((i) => i.caller)).toContain('goUse')
    expect(parsed.items.map((i) => i.caller)).not.toContain('tsUse')
    expect(parsed.setAside).toEqual({ rows: 1, typed: 0, sameFile: 0, language: 1 })
    expect(stderr).toMatch(/1 reference row set aside for .*wbRead426/)
  })

  it('keeps a C call of an exported Go function', () => {
    const { parsed } = callersOf('lib.go', 'WbExport426', {
      'lib.go': 'package lib\nfunc WbExport426() int { return 1 }\n',
      'use.c': 'int cUse(void) { return WbExport426(); }\n',
    })
    expect(parsed.items.map((i) => i.caller)).toContain('cUse')
  })

  // HAND-DERIVED: each pair is a caller file and a definition file that share a runtime or a build (JVM, .NET, Apple native). The index records no call refs for Kotlin, Scala, F# or Swift (REF_LANGUAGES in src/parser.ts), so the production filter gets hand-made rows for them.
  it.each([
    ['Kotlin calling Java', 'Lib.java', 'use.kt'],
    ['Scala calling Java', 'Lib.java', 'use.scala'],
    ['F# calling C#', 'Lib.cs', 'use.fs'],
    ['Swift calling Objective-C', 'lib.mm', 'use.swift'],
  ])('filterRefsForSymbol keeps a caller when %s', (_label, defFile, useFile) => {
    const row = { filePath: `/proj491/${useFile}`, name: 'wbSister491', line: 3, col: 4, context: 'wbSister491()' }
    const setAside: TypedSetAside = { rows: 0 }
    const kept = filterRefsForSymbol([row], 'wbSister491', `/proj491/${defFile}`, () => [], setAside)
    expect(kept).toEqual([row])
    expect(setAside.rows).toBe(0)
  })

  it.each([
    ['GraphQL', 'schema.graphql', 'type WbGql491 {\n  a: Int\n}\n', 'WbGql491'],
    ['Protocol Buffers', 'svc.proto', 'syntax = "proto3";\nmessage WbProto491 { int32 a = 1; }\n', 'WbProto491'],
  ])('keeps a TypeScript caller of a %s name', (_label, defFile, defText, name) => {
    const { parsed } = callersOf(defFile, name, { [defFile]: defText, 'use.ts': `export function tsUse491() { return ${name}() }\n` })
    expect(parsed.items.map((i) => i.caller)).toContain('tsUse491')
  })

  it('answers the sister-language table from one place', () => {
    for (const [a, b] of [['kotlin', 'java'], ['scala', 'java'], ['groovy', 'kotlin'], ['clojure', 'java'], ['fsharp', 'csharp'], ['vb', 'csharp'], ['swift', 'objc'], ['objc', 'cpp'], ['elixir', 'erlang'], ['powershell', 'bash']]) {
      expect(languagesInteroperate(a ?? '', b ?? ''), `${a} to ${b}`).toBe(true)
      expect(languagesInteroperate(b ?? '', a ?? ''), `${b} to ${a}`).toBe(true)
    }
    for (const schema of ['graphql', 'proto', 'thrift', 'sql']) expect(languagesInteroperate('typescript', schema), schema).toBe(true)
    expect(languagesInteroperate('java', 'csharp')).toBe(false)
    expect(languagesInteroperate('kotlin', 'swift')).toBe(false)
    expect(languagesInteroperate('typescript', 'java')).toBe(false)
    expect(languagesInteroperate('proto', 'typescript')).toBe(false)
  })

  it('answers the interop table from one place', () => {
    expect(languagesInteroperate('typescript', 'javascript')).toBe(true)
    for (const l of ['go', 'python', 'rust', 'cpp']) {
      expect(languagesInteroperate('c', l)).toBe(true)
      expect(languagesInteroperate(l, 'c')).toBe(true)
    }
    expect(languagesInteroperate('typescript', 'go')).toBe(false)
    expect(languagesInteroperate('go', 'python')).toBe(false)
    expect(languagesInteroperate('unknown', 'go')).toBe(true)
  })
})
