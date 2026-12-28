import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAnswer } from '../src/answer_router.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'
import { runBriefCore } from '../src/read_brief.js'
import { runRead } from '../src/read_commands.js'
import { runSymbol } from '../src/read_symbol.js'
import { captureStdout } from './helpers/capture-stdout.js'

// HAND-DERIVED: a header that only declares and a source file that defines, written the way any C or C++ project lays them out; `include/` sorts before `src/`, so the declaration is the first row by path.
const FILES: Record<string, string> = {
  'include/widget.h': 'class Widget {\npublic:\n  int sizeHint() const;\n  int other();\n};\n',
  'src/widget.cpp': '#include "widget.h"\nint Widget::sizeHint() const {\n  return 42;\n}\nint Widget::other() { return 1; }\n',
  'include/proto.h': 'int addTwo(int a, int b);\n',
  'src/proto.c': '#include "proto.h"\nint addTwo(int a, int b) {\n  return a + b;\n}\n',
  'src/dup_a.cpp': 'int dupName() {\n  return 1;\n}\n',
  'src/dup_b.cpp': 'int dupName() {\n  return 2;\n}\n',
  'src/over.ts': 'export function over(a: string): void\nexport function over(a: number): void\nexport function over(a: unknown): void {\n  void a\n}\n',
}

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cdef-first-')))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  for (const [rel, text] of Object.entries(FILES)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    indexFileSync(normalizePath(file), globalDbPath())
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

const read = (spec: string): { text: string; code: number } => runRead({ spec, projectRoot: root })

describe('a definition leads its body-less declaration', () => {
  it.each([
    ['sizeHint', 'return 42', 'include/widget.h:3'],
    ['addTwo', 'return a + b', 'include/proto.h:1'],
  ])('symbol %s lists the definition first', (name, body) => {
    const text = runSymbol({ name }).text
    expect(text.indexOf(body)).toBeGreaterThanOrEqual(0)
    expect(text.indexOf(body)).toBeLessThan(text.indexOf('include/'))
  })

  it.each([
    ['Widget::sizeHint', 'return 42', 'include/widget.h:3'],
    ['sizeHint', 'return 42', 'include/widget.h:3'],
    ['addTwo', 'return a + b', 'include/proto.h:1'],
  ])('read %s serves the definition and names the declaration', (spec, body, declared) => {
    const r = read(spec)
    expect(r.code).toBe(0)
    expect(r.text).toContain(body)
    expect(r.text).toContain(`declared at ${declared}`)
  })

  it('brief on a bare name serves the definition', () => {
    const r = runBriefCore({ spec: 'sizeHint', projectRoot: root })
    expect(r.code).toBe(0)
    expect(r.text).toContain('return 42')
    expect(r.text).toContain('declared at include/widget.h:3')
  })

  it('the answer router picks the one definition and names the declaration', () => {
    const out = captureStdout(() => {
      runAnswer({ question: 'Callers of sizeHint' })
    })
    expect(out).toContain('via: token-goat callers src/widget.cpp::Widget.sizeHint')
    expect(out).toContain('declared at include/widget.h:3')
  })
})

describe('what must stay as it was', () => {
  it('a header-qualified read returns the declaration in that header', () => {
    const r = read('include/widget.h::sizeHint')
    expect(r.code).toBe(0)
    expect(r.text).toContain('int sizeHint() const;')
    expect(r.text).not.toContain('return 42')
  })

  it('two real definitions in two files are still several', () => {
    const r = read('dupName')
    expect(r.code).toBe(1)
    expect(r.text).toContain('dup_a.cpp')
    expect(r.text).toContain('dup_b.cpp')
    let code = -1
    const out = captureStdout(() => {
      code = runAnswer({ question: 'Callers of dupName' })
    })
    expect(code).not.toBe(0)
    expect(out).not.toContain('via:')
  })

  it('a TypeScript overload set keeps its row order', () => {
    const text = runSymbol({ name: 'over' }).text
    expect(text.indexOf('over(a: string)')).toBeLessThan(text.indexOf('over(a: number)'))
    expect(text.indexOf('over(a: number)')).toBeLessThan(text.indexOf('over(a: unknown)'))
  })
})
