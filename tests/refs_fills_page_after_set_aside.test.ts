/** `refs file::name` stopped its query at the limit, set rows aside as other declarations, and never refilled the page: a short list that read as complete. Provenance: HAND-DERIVED. Each caller file is written by hand and indexed through the real parser; which `run` a call binds to follows from the class it is made on (`new A().run()` binds to A.run), worked out without the code. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runRefs } from '../src/read_refs.js'

let root: string
let cwdSpy: ReturnType<typeof vi.spyOn>

function seed(rel: string, body: string): void {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  indexFileSync(normalizePath(file), globalDbPath())
}

function callA(name: string): string {
  return `import { A } from './a'\nexport function ${name}(): number {\n  return new A().run()\n}\n`
}

function callB(name: string): string {
  return `import { B } from './b'\nexport function ${name}(): number {\n  return new B().run()\n}\n`
}

function run(spec: string, extra: { limit?: number; json?: boolean }): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true })
  try {
    const code = runRefs({ spec, projectRoot: root, ...extra })
    return { code, stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-refsfill-')))
  fs.mkdirSync(path.join(root, '.git'))
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler', target: 'es2022' } }))
  seed('a.ts', 'export class A {\n  run(): number {\n    return 1\n  }\n}\n')
  seed('b.ts', 'export class B {\n  run(): number {\n    return 2\n  }\n  other(): number {\n    return 3\n  }\n}\n')
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(() => {
  cwdSpy.mockRestore()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('refs file::name refills a page that the type check emptied', () => {
  it('lists the later callers when the first page holds only calls of the other declaration', () => {
    for (let i = 1; i <= 5; i++) seed(`c${i}.ts`, callA(`viaA${i}`))
    seed('d1.ts', callB('viaB1'))
    seed('d2.ts', callB('viaB2'))
    const out = run(`${normalizePath(path.join(root, 'b.ts'))}::run`, { limit: 3 })
    expect(out.stdout + out.stderr).not.toMatch(/No references found/)
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('viaB1')
    expect(out.stdout).toContain('viaB2')
    expect(out.stdout).not.toContain('viaA')
  })

  it('fills a half-full page from later rows and keeps the JSON total honest', () => {
    for (let i = 1; i <= 3; i++) seed(`c${i}.ts`, callA(`viaA${i}`))
    seed('d1.ts', callB('viaB1'))
    seed('d2.ts', callB('viaB2'))
    const out = run(`${normalizePath(path.join(root, 'b.ts'))}::run`, { limit: 4, json: true })
    const parsed = JSON.parse(out.stdout) as { items: Array<{ symbol?: string; enclosingSymbol?: string }>; truncated: boolean; totalCount: number }
    expect(JSON.stringify(parsed.items)).toContain('viaB1')
    expect(JSON.stringify(parsed.items)).toContain('viaB2')
    expect(parsed.items).toHaveLength(2)
    expect(parsed.truncated).toBe(false)
    expect(parsed.totalCount).toBe(2)
  })

  it('cuts the refilled page to the limit and says the rest exists', () => {
    for (let i = 1; i <= 2; i++) seed(`c${i}.ts`, callA(`viaA${i}`))
    for (let i = 1; i <= 3; i++) seed(`d${i}.ts`, callB(`viaB${i}`))
    const out = run(`${normalizePath(path.join(root, 'b.ts'))}::run`, { limit: 2, json: true })
    const parsed = JSON.parse(out.stdout) as { items: unknown[]; truncated: boolean; totalCount: number }
    expect(parsed.items).toHaveLength(2)
    expect(JSON.stringify(parsed.items)).not.toContain('viaA')
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalCount).toBe(3)
  })

  it('does the same for the several-names form', () => {
    for (let i = 1; i <= 5; i++) seed(`c${i}.ts`, callA(`viaA${i}`))
    seed('d1.ts', callB('viaB1'))
    seed('d2.ts', callB('viaB2'))
    const out = run(`${normalizePath(path.join(root, 'b.ts'))}::run,other`, { limit: 3 })
    expect(out.stdout).toContain('viaB1')
    expect(out.stdout).toContain('viaB2')
    expect(out.stdout).not.toContain('viaA')
  })

  it('a name in more files than the type check handles keeps the first page and says they are name matches only', () => {
    for (let i = 1; i <= 51; i++) seed(`c${String(i).padStart(2, '0')}.ts`, callA(`viaA${i}`))
    seed('d1.ts', callB('viaB1'))
    const out = run(`${normalizePath(path.join(root, 'b.ts'))}::run`, { limit: 3, json: true })
    const parsed = JSON.parse(out.stdout) as { items: unknown[]; truncated: boolean; totalCount: number; nameOnly?: { files: number } }
    expect(parsed.items).toHaveLength(3)
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalCount).toBe(52)
    expect(parsed.nameOnly).toEqual({ files: 52 })
    expect(out.stderr).toMatch(/name matches only.*52 files/)
  })
})
