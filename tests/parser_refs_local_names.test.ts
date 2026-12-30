/** Regression: a parameter or local variable named like a project function was stored as a use of that function when passed on as a value. Provenance: HAND-DERIVED, the source lines below are written for the case and the expected counts are read off them, not off the extractor. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-local-names-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function uses(name: string, target: string, lines: string[]): Promise<number> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return (await parseFile(file)).refs.filter((r) => r.name === target).length
}

describe('a value use of a name the enclosing function binds', () => {
  it.each([
    ['a TypeScript parameter', ['export function run(handleEvent: Handler) {', '  items.forEach(handleEvent)', '}']],
    ['a TypeScript local constant', ['export function run() {', '  const handleEvent = make()', '  items.forEach(handleEvent)', '}']],
    ['a TypeScript destructured parameter', ['export function run({ handleEvent }: Opts) {', '  items.forEach(handleEvent)', '}']],
    ['a TypeScript parameter of an outer function', ['export function run(handleEvent: Handler) {', '  return () => items.map(handleEvent)', '}']],
    ['an arrow function parameter', ['export const run = (handleEvent: Handler) => items.forEach(handleEvent)']],
    ['a catch clause binding', ['export function run() {', '  try { go() } catch (handleEvent) { items.forEach(handleEvent) }', '}']],
  ])('is not a use of the project function: %s', async (_label, lines) => {
    expect(await uses('a.ts', 'handleEvent', lines)).toBe(0)
  })

  it.each([
    ['a Python parameter', ['def run(handle_event):', '    return apply(handle_event)']],
    ['a Python local assignment', ['def run():', '    handle_event = make()', '    return apply(handle_event)']],
    ['a Python default parameter', ['def run(handle_event=None):', '    return apply(handle_event)']],
    ['a Python loop variable', ['def run(items):', '    for handle_event in items:', '        apply(handle_event)']],
  ])('is not a use of the project function: %s', async (_label, lines) => {
    expect(await uses('a.py', 'handle_event', lines)).toBe(0)
  })
})

describe('a value use that stays', () => {
  it('is kept in a function that does not bind the name, beside one that does', async () => {
    const lines = ['export function bound(handleEvent: Handler) {}', 'export function free() {', '  items.forEach(handleEvent)', '}']
    expect(await uses('b.ts', 'handleEvent', lines)).toBe(1)
  })

  it('is kept above a nested function that binds the name for itself only', async () => {
    const lines = ['export function run() {', '  items.forEach(handleEvent)', '  function inner(handleEvent: Handler) {}', '}']
    expect(await uses('c.ts', 'handleEvent', lines)).toBe(1)
  })

  it('is kept at the top of a file, where no function binds the name', async () => {
    expect(await uses('d.ts', 'handleEvent', ['items.forEach(handleEvent)'])).toBe(1)
    expect(await uses('d.py', 'handle_event', ['apply(handle_event)'])).toBe(1)
  })

  it('is kept for a function passed by name to a helper in a file that binds nothing', async () => {
    expect(await uses('e.ts', 'handleEvent', ['export function run() {', '  items.forEach(handleEvent)', '}'])).toBe(1)
    expect(await uses('e.py', 'handle_event', ['def run():', '    return apply(handle_event)'])).toBe(1)
  })

  it('still records a call of a name the function binds', async () => {
    expect(await uses('f.ts', 'handleEvent', ['export function run(handleEvent: Handler) {', '  handleEvent()', '}'])).toBe(1)
    expect(await uses('f.py', 'handle_event', ['def run(handle_event):', '    handle_event()'])).toBe(1)
  })
})

describe('a Python name the function declares global or nonlocal', () => {
  // HAND-DERIVED: Python reference, simple statements: a name in a global or nonlocal statement is the module's or the enclosing function's, not a local.
  it.each([
    ['a global name assigned in the function', ['def run():', '    global handle_event', '    handle_event = make()', '    return apply(handle_event)']],
    ['a global name among several', ['def run():', '    global other, handle_event', '    handle_event = make()', '    return apply(handle_event)']],
  ])('is still a use of the module name: %s', async (_label, lines) => {
    expect(await uses('g.py', 'handle_event', lines)).toBe(1)
  })

  it('leaves a nonlocal name to the enclosing function that binds it', async () => {
    const lines = ['def run():', '    handle_event = 1', '    def inner():', '        nonlocal handle_event', '        handle_event = make()', '        return apply(handle_event)', '    return inner']
    expect(await uses('n.py', 'handle_event', lines)).toBe(0)
  })

  it('still treats an undeclared assignment of the same name as local', async () => {
    const lines = ['def run():', '    global other', '    handle_event = make()', '    return apply(handle_event)']
    expect(await uses('h.py', 'handle_event', lines)).toBe(0)
  })
})

describe('a hostile nesting of functions that bind names', () => {
  it('finishes on thousands of nested arrow functions each binding a parameter', async () => {
    const depth = 3000
    let src = 'export const outer = ' + 'handleEvent => '.repeat(depth) + 'items.forEach(handleEvent)'
    src += '\n'
    const file = path.join(TMP, 'deep.ts')
    fs.writeFileSync(file, src)
    const refs = (await parseFile(file)).refs
    expect(Array.isArray(refs)).toBe(true)
  })
})
