/** A condition that names a boolean function without calling it is always true (or, negated, always false), and TypeScript reports only the plain `if (fn)` form. `isNew && !isWindows` once kept new files at 0600 on every system, and the rows that would have shown it were skipped on Windows. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { pinnedPopulation } from './population.js'

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? sources(p) : e.name.endsWith('.ts') ? [p] : []
  })
}

const parse = (name: string, text: string): ts.SourceFile => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}

/** Names of the functions declared to return boolean. */
function booleanFunctions(file: ts.SourceFile): string[] {
  const out: string[] = []
  walk(file, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name !== undefined && n.type?.kind === ts.SyntaxKind.BooleanKeyword) out.push(n.name.text)
  })
  return out
}

/** Names this file binds to a variable, a parameter or a destructured field, which hide a function of the same name. */
function rebound(file: ts.SourceFile): Set<string> {
  const out = new Set<string>()
  walk(file, (n) => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) out.add(n.name.text)
  })
  return out
}

function uncalled(file: ts.SourceFile, names: ReadonlySet<string>): string[] {
  const local = rebound(file)
  const out: string[] = []
  walk(file, (n) => {
    if (!ts.isIdentifier(n) || !names.has(n.text) || local.has(n.text)) return
    const p = n.parent
    const logical = ts.isBinaryExpression(p) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(p.operatorToken.kind)
    const negated = ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken
    const tested = (ts.isConditionalExpression(p) && p.condition === n) || ((ts.isIfStatement(p) || ts.isWhileStatement(p)) && p.expression === n)
    if (logical || negated || tested) out.push(`${path.basename(file.fileName)}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.text}`)
  })
  return out
}

describe('a boolean function used as a condition is called', () => {
  // HAND-DERIVED from the meaning of each line.
  it('finds each uncalled form and leaves a call, a callback and a local variable alone', () => {
    const names = new Set(['isWindows'])
    const hits = (text: string): number => uncalled(parse('x.ts', text), names).length
    for (const bad of ['if (a && !isWindows) f()', 'if (isWindows) f()', 'const x = isWindows ? 1 : 2', 'const x = b || isWindows']) expect(hits(bad), bad).toBe(1)
    for (const ok of ['if (a && !isWindows()) f()', 'list.filter(isWindows)', 'const isWindows = true; if (!isWindows) f()', 'if (o.isWindows) f()']) expect(hits(ok), ok).toBe(0)
  })

  it('holds for every source file', () => {
    const files = pinnedPopulation({ what: 'source files scanned for uncalled boolean functions', items: sources(srcDir), floor: 500 }).map((p) => parse(p, fs.readFileSync(p, 'utf8')))
    const names = new Set(files.flatMap(booleanFunctions))
    expect(names.has('isWindows')).toBe(true)
    expect(files.flatMap((f) => uncalled(f, names))).toEqual([])
  })
})
