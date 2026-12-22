import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPTS = path.resolve(__dirname, '..', '..', 'scripts')
const JS_FILE = path.join(SCRIPTS, 'post-merge.mjs')
const TYPES_FILE = path.join(SCRIPTS, 'post-merge.d.mts')

interface ExportShape {
  kind: 'const' | 'function'
  params: number | null
}

// Reads each top-level export's kind and parameter count from its declaration; a function body is never read.
function exportShapes(source: string): Map<string, ExportShape> {
  const shapes = new Map<string, ExportShape>()
  for (const match of source.matchAll(/^export (const|function) ([A-Za-z_$][\w$]*)/gm)) {
    const kind = match[1] as ExportShape['kind']
    const end = (match.index ?? 0) + match[0].length
    shapes.set(match[2], { kind, params: kind === 'function' ? countParams(source, end) : null })
  }
  return shapes
}

// Counts the top-level parameters of the list that opens at or after `from`; commas inside types, defaults and strings do not split.
function countParams(source: string, from: number): number {
  const open = source.indexOf('(', from)
  if (open < 0) throw new Error('export function without a parameter list')
  let depth = 1
  let params = 0
  let segment = false
  let quote = ''
  for (let i = open + 1; i < source.length; i++) {
    const ch = source[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++
    else if (ch === ')' || ch === ']' || ch === '}' || (ch === '>' && source[i - 1] !== '=')) depth--
    if (depth === 0) return segment ? params + 1 : params
    if (depth === 1 && ch === ',') {
      if (segment) params++
      segment = false
    } else if (!/\s/.test(ch)) {
      segment = true
    }
  }
  throw new Error('export parameter list is not closed')
}

function show(shape: ExportShape): string {
  return shape.kind === 'const' ? 'is a const' : `takes ${shape.params} parameter(s)`
}

// Returns one problem per export the two files disagree on; empty means the declarations match the exports.
function shapeProblems(js: string, types: string): string[] {
  const exported = exportShapes(js)
  const declared = exportShapes(types)
  const problems: string[] = []
  for (const [name, shape] of exported) {
    const decl = declared.get(name)
    if (decl === undefined) problems.push(`${name}: exported by post-merge.mjs but not declared in post-merge.d.mts`)
    else if (decl.kind !== shape.kind || decl.params !== shape.params) {
      problems.push(`${name}: post-merge.mjs ${show(shape)}, post-merge.d.mts declares it as ${show(decl)}`)
    }
  }
  for (const name of declared.keys()) {
    if (!exported.has(name)) problems.push(`${name}: declared in post-merge.d.mts but not exported by post-merge.mjs`)
  }
  return problems
}

describe('post-merge.d.mts declares the exports of post-merge.mjs', () => {
  it('the checked-in pair agrees on every export name, kind and parameter count', () => {
    expect(shapeProblems(fs.readFileSync(JS_FILE, 'utf8'), fs.readFileSync(TYPES_FILE, 'utf8'))).toEqual([])
  })

  // HAND-DERIVED: the fixtures below are written by hand from the rule (a declaration per export, same parameter count), not from the parser.
  const types = 'export function f(a: number, b?: string): void\nexport const K: string\n'

  it('an edit inside a function body, with the exports unchanged, passes', () => {
    const js = "export function f(a, b = 1) {\n  return a + b + 1\n}\nexport const K = 'x'\n"
    expect(shapeProblems(js, types)).toEqual([])
  })

  it('an export added to the .mjs with no declaration fails', () => {
    const js = "export function f(a, b = 1) {\n  return a + b\n}\nexport const K = 'x'\nexport function planted(x) {\n  return x\n}\n"
    expect(shapeProblems(js, types)).toEqual(['planted: exported by post-merge.mjs but not declared in post-merge.d.mts'])
  })

  it('a parameter added to an export without a matching declaration fails', () => {
    const js = "export function f(a, b = 1, c) {\n  return a + b + c\n}\nexport const K = 'x'\n"
    expect(shapeProblems(js, types)).toEqual(['f: post-merge.mjs takes 3 parameter(s), post-merge.d.mts declares it as takes 2 parameter(s)'])
  })

  it('a declaration whose export was removed from the .mjs fails', () => {
    const js = "export function f(a, b = 1) {\n  return a + b\n}\n"
    expect(shapeProblems(js, types)).toEqual(['K: declared in post-merge.d.mts but not exported by post-merge.mjs'])
  })

  it('a function exported as a const, or the reverse, fails', () => {
    const js = "export function f(a, b = 1) {\n  return a + b\n}\nexport function K() {\n  return 'x'\n}\n"
    expect(shapeProblems(js, types)).toEqual(['K: post-merge.mjs takes 0 parameter(s), post-merge.d.mts declares it as is a const'])
  })
})
