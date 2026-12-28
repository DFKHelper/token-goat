/** Regression: a C++ class that only declares its methods (the whole of a typical header) indexed no method at all, while the same prototype at file level was stored, so `symbol` and `callers` found nothing for `sizeHint` or `Fire`; a conversion operator written in a class (`operator bool() const { ... }`) was dropped too. Provenance: the source texts are HAND-DERIVED from the declaration forms the P52 probe headers use (S/p52_probe, report_w419.md); the node shapes the fix relies on (a method declaration with a body-less `function_declarator` is a `field_declaration` inside a class body, a constructor or destructor is a `declaration`, a conversion operator is an `operator_cast`, a function-pointer field has a `parenthesized_declarator` inside its `function_declarator`) are CAPTURE: a dump of these exact texts with tree-sitter-cpp from node_modules. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cpp-declared-'))
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function parse(name: string, source: string) {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, source)
  return (await parseFile(file)).symbols
}

const lines = (...l: string[]): string => l.join('\n') + '\n'

describe('methods a C++ class only declares', () => {
  it('stores a class with three declared methods and no bodies as three methods of that class', async () => {
    const source = lines(
      'class Widget {', // 1
      ' public:', // 2
      '  QSize sizeHint() const override;', // 3
      '  virtual void Fire() = 0;', // 4
      '  static int count(int x);', // 5
      '};', // 6
    )
    for (const name of ['decl.h', 'decl.hpp', 'decl.cpp']) {
      const rows = (await parse(name, source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}/${s.parent ?? ''}`)
      expect(rows, name).toEqual(['sizeHint@3/Widget', 'Fire@4/Widget', 'count@5/Widget'])
    }
  })

  it('stores a declared constructor, destructor, operator and conversion operator under their own names', async () => {
    const source = lines(
      'class W : public B {', // 1
      ' public:', // 2
      '  W();', // 3
      '  explicit W(int a);', // 4
      '  virtual ~W();', // 5
      '  bool operator==(const W& o) const;', // 6
      '  operator int() const;', // 7
      '  operator bool() const { return true; }', // 8
      '};', // 9
    )
    const rows = (await parse('ctor.h', source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}/${s.parent ?? ''}`)
    expect(rows).toEqual(['W@3/W', 'W@4/W', '~W@5/W', 'operator==@6/W', 'operator int@7/W', 'operator bool@8/W'])
  })

  it('stores no method for a field, a function-pointer field, a friend declaration or a using line', async () => {
    const source = lines(
      'class W : public B {', // 1
      ' public:', // 2
      '  int n;', // 3
      '  void (*cb)(int);', // 4
      '  int arr[3];', // 5
      '  std::function<void(int)> fn;', // 6
      '  friend void helper(W&);', // 7
      '  using B::run;', // 8
      '  int real(int a);', // 9
      '};', // 10
    )
    const syms = await parse('fields.h', source)
    expect(syms.filter((s) => s.parent === 'W').map((s) => s.name)).toEqual(['real'])
    expect(syms.map((s) => s.name)).not.toEqual(expect.arrayContaining(['n', 'cb', 'arr', 'fn', 'run']))
  })

  it('keeps both rows when the class also defines the method in the same file, each line once', async () => {
    const source = lines(
      'class W {', // 1
      ' public:', // 2
      '  int run(int a);', // 3
      '  int inl(int a) { return a; }', // 4
      '};', // 5
      'int W::run(int a) { return a; }', // 6
    )
    const rows = (await parse('both.cpp', source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}/${s.parent ?? ''}`)
    expect(rows).toEqual(['run@3/W', 'inl@4/W', 'run@6/W'])
  })

  it('stores a declared method in a nested class and a struct, and keeps one row per declaration line', async () => {
    const source = lines(
      'struct Outer {', // 1
      '  struct Inner {', // 2
      '    void go();', // 3
      '  };', // 4
      '  void stop();', // 5
      '};', // 6
    )
    const rows = (await parse('nested.h', source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}/${s.parent ?? ''}`)
    expect(rows).toEqual(['go@3/Inner', 'stop@5/Outer'])
  })

  it('reads a class with thousands of declared methods, one row for each', async () => {
    // The assertion is on the rows, never on a clock: a scan that ran back over the class body for each member would not finish here.
    const body = Array.from({ length: 4000 }, (_, i) => `  int m${i}(int a);`).join('\n')
    const symbols = await parse('many.h', `class Big {\n public:\n${body}\n};\n`)
    expect(symbols.filter((s) => s.kind === 'function' && s.parent === 'Big').length).toBe(4000)
  })
})
