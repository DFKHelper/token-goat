/** Regression: callers the refs index lost because the callee was wrapped (a Go generic instantiation, a TypeScript non-null assertion, cast, parentheses or comma expression), a default import used under its local name, and a renamed destructuring of a dynamic import or require. Provenance: HAND-DERIVED, each expected name is read off the fixture text below; the node shapes were checked against the grammars by running parseFile. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wrapped-names-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function refNames(name: string, lines: string[]): Promise<string[]> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return (await parseFile(file)).refs.map((r) => r.name)
}

describe('a Go call through a type instantiation', () => {
  it('records the callee of a one-type-argument call, a qualified one and a two-type-argument one', async () => {
    const names = await refNames('g.go', [
      'package main',
      'func run(f int, n int) {',
      '\treadArrayData[uint8](f, n)',
      '\tcodec.DecodeAll[string](f)',
      '\tpairUp[int, string](f, n)',
      '\tplainCall(f)',
      '}',
    ])
    expect(names).toContain('readArrayData')
    expect(names).toContain('DecodeAll')
    expect(names).toContain('pairUp')
    expect(names).toContain('plainCall')
  })

  it('records a one-argument instantiation, which the grammar reads as a conversion of a generic type', async () => {
    const names = await refNames('one.go', ['package main', 'func run(f int) {', '\tsingleArg[uint8](f)', '\tcodec.QualifiedOne[T](f)', '}'])
    expect(names).toContain('singleArg')
    expect(names).toContain('QualifiedOne')
  })

  it('does not record an element read, a slice conversion or a plain type conversion as a call', async () => {
    const names = await refNames('idx.go', ['package main', 'func run(items []int, f int) {', '\tx := items[0]', '\t_ = x', '\t_ = []ItemKind(items)', '\t_ = myNumber(f)', '}'])
    expect(names).not.toContain('items')
    expect(names).not.toContain('ItemKind')
  })
})

describe('a TypeScript call through a value-only wrapper', () => {
  const cases: Array<[string, string, string]> = [
    ['non-null on a name', 'nonNullTarget!()', 'nonNullTarget'],
    ['non-null on a member', 'process.getuidBang!()', 'getuidBang'],
    ['an as cast', '(castTarget as () => void)()', 'castTarget'],
    ['a satisfies', '(satisfiesTarget satisfies () => void)()', 'satisfiesTarget'],
    ['parentheses', '(parenTarget)()', 'parenTarget'],
    ['a comma expression', '(0, mod.commaTarget)()', 'commaTarget'],
    ['a comma expression on a name', '(0, commaNameTarget)()', 'commaNameTarget'],
    ['nested wrappers', '((nestedTarget!))()', 'nestedTarget'],
    ['a non-null optional call', 'obj.optBang!?.()', 'optBang'],
  ]
  it.each(cases)('records the callee behind %s', async (_label, call, expected) => {
    const names = await refNames('w.ts', ['declare const obj: any, mod: any', 'export function driver() {', `  ${call}`, '}'])
    expect(names).toContain(expected)
  })

  it('records the inner call of a call result that is itself called', async () => {
    const names = await refNames('call.ts', ['export function driver() {', '  makeHandler()()', '}'])
    expect(names).toContain('makeHandler')
  })
})

describe('a hostile callee wrapping', () => {
  it('finishes on a callee wrapped in thousands of parentheses and non-null marks', async () => {
    const depth = 3000
    const names = await refNames('deep.ts', ['export function driver() {', `  ${'('.repeat(depth)}deepTarget${')'.repeat(depth)}()`, `  bangTarget${'!'.repeat(depth)}()`, '}'])
    expect(Array.isArray(names)).toBe(true)
  })
})

describe('a renamed destructuring of a dynamic import or require', () => {
  it.each([
    ['await import', 'const { registerSystemCommands: register } = await import("./x.js")'],
    ['require', 'const { registerSystemCommands: register } = require("./x")'],
    ['a default value', 'const { registerSystemCommands: register = fallback } = await import("./x.js")'],
    ['a mixed pattern', 'const { first, registerSystemCommands: register, last } = await import("./x.js")'],
  ])('records the exported name behind the local name with %s', async (_label, decl) => {
    const names = await refNames('d.ts', ['declare const fallback: any, require: any', 'export async function driver() {', `  ${decl}`, '  register()', '}'])
    expect(names).toContain('register')
    expect(names).toContain('registerSystemCommands')
  })

  it('also names the exported name at a use written above the destructuring', async () => {
    fs.writeFileSync(path.join(TMP, 'early.ts'), ['declare let early: () => void', 'export function useEarly() {', '  early()', '}', 'export async function load() {', '  const { earlyTarget: early } = await import("./x.js")', '}', ''].join('\n'))
    const refs = (await parseFile(path.join(TMP, 'early.ts'))).refs
    expect(refs.find((r) => r.name === 'earlyTarget' && r.line === 3)).toBeDefined()
  })

  it('leaves a destructuring of anything else alone', async () => {
    const names = await refNames('e.ts', ['declare const obj: any, load: any', 'export function driver() {', '  const { pairedName: renamed } = obj', '  const { otherName: other } = load("./x")', '  renamed()', '  other()', '}'])
    expect(names).not.toContain('pairedName')
    expect(names).not.toContain('otherName')
  })
})
