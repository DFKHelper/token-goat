/** Regression: a C or C++ function written as a capital-letter macro call (`NODE_METHOD(JS_prepare) { ... }`) was stored under the macro's name, so a binding file held a dozen rows called NODE_METHOD and `read file::JS_prepare` found nothing; and a `#define` with a value (`#define SQLITE_BUSY 5`) or with arguments was not stored at all. Provenance: the source texts are HAND-DERIVED, cut down from the shapes the P52 probe measured in better-sqlite3 `database.cpp` and `sqlite3.h` (report_401_P52.md, improvements 1 and 2), and the tree shapes (a function_definition whose declarator is the macro word and whose parameter_declaration holds the argument as a type_identifier, preproc_def and preproc_function_def with name and value fields) are CAPTURE: a dump of these texts with tree-sitter-cpp from node_modules. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cpp-macro-names-'))
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function rows(name: string, source: string): Promise<Array<{ name: string; kind: string; lineStart: number }>> {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, source)
  return (await parseFile(file)).symbols.map((s) => ({ name: s.name, kind: s.kind, lineStart: s.lineStart }))
}

const names = (all: ReadonlyArray<{ name: string }>): string[] => all.map((s) => s.name)

describe('a function made by a capital-letter macro call', () => {
  it('takes the last argument as its name', async () => {
    const found = await rows(
      'database.cpp',
      ['NODE_METHOD(JS_prepare) {', '  int a = 1;', '}', 'NODE_GETTER(JS_open) {', '  return;', '}', 'INIT(Init) { x(); }', ''].join('\n'),
    )
    expect(names(found)).toEqual(['JS_prepare', 'JS_open', 'Init'])
    expect(found.every((s) => s.kind === 'function')).toBe(true)
  })

  it('takes the last of two plain words, and the same name may repeat', async () => {
    const found = await rows(
      'two.cpp',
      ['NODE_GETTER(Database, JS_open) {', '  return;', '}', 'NODE_GETTER(Statement, JS_open) {', '  return;', '}', ''].join('\n'),
    )
    expect(names(found)).toEqual(['JS_open', 'JS_open'])
  })

  it('keeps the macro name when the last argument is not a plain word', async () => {
    const found = await rows(
      'keep.cpp',
      ['TEST_CASE("adds numbers") {', '  int a = 1;', '}', 'NODE_METHOD(Database::Foo) {', '  int a = 1;', '}', 'NODE_METHOD(int) {', '  int a = 1;', '}', ''].join('\n'),
    )
    expect(names(found)).toEqual(['NODE_METHOD', 'NODE_METHOD'])
  })

  it('leaves an ordinary function and a lower-case call alone', async () => {
    const found = await rows('plain.cpp', ['int add(int a, int b) {', '  return a + b;', '}', 'Widget(Foo foo) {', '  int a = 1;', '}', ''].join('\n'))
    expect(names(found)).toEqual(['add', 'Widget'])
  })
})

describe('a preprocessor definition', () => {
  const header = [
    '#ifndef LIB_H',
    '#define LIB_H',
    '#define SQLITE_BUSY 5',
    '#define MAX(a, b) ((a) > (b) ? (a) : (b))',
    '#define __LIB_HIDDEN 1',
    '#define EMPTY_FLAG',
    'int add(int a, int b);',
    '#endif',
    '',
  ].join('\n')

  it('is a row when it has a value or arguments', async () => {
    const found = await rows('lib.h', header)
    expect(found.filter((s) => s.name === 'SQLITE_BUSY')).toEqual([{ name: 'SQLITE_BUSY', kind: 'constant', lineStart: 3 }])
    expect(found.filter((s) => s.name === 'MAX')).toEqual([{ name: 'MAX', kind: 'macro', lineStart: 4 }])
  })

  it('is no row for an include guard, a double-underscore name or a definition without a value', async () => {
    const found = await rows('lib.h', header)
    expect(names(found).sort()).toEqual(['MAX', 'SQLITE_BUSY', 'add'])
  })

  it('also reads in a C file', async () => {
    const found = await rows('lib.c', '#define LIMIT 10\nint f(void) { return LIMIT; }\n')
    expect(names(found)).toEqual(['LIMIT', 'f'])
  })
})
