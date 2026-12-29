import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { TREE_SITTER_LANGUAGES } from '../src/language_specs.js'
import { queryRefs, querySymbols } from '../src/index_reader.js'
import {
  indexFileSync,
  isParseSkipEligible,
  isTreeSitterAvailable,
  isUnderSkipDir,
  parseFile,
  stripPythonStringQuotes,
} from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-parser-'))
})

afterEach(() => {
  // Close cached SQLite handles first; on Windows an open WAL file blocks the recursive rmSync with EPERM.
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function write(name: string, content: string): string {
  const p = path.join(TMP, name)
  fs.writeFileSync(p, content)
  return p
}

describe('parseFile', () => {
  it('extracts function declarations from a .ts file', async () => {
    const file = write(
      'a.ts',
      'export function foo(x: number): string { return String(x); }\n' +
        'function bar() { return 1; }\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('typescript')
    const names = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    expect(names).toContain('foo')
    expect(names).toContain('bar')
  })

  it('extracts object literal methods and multiline configs from JS/TS frontend code', async () => {
    const file = write(
      'chart_config.js',
      'export const chartOptions = {\n' +
      '  responsive: true,\n' +
      '  plugins: {\n' +
      '    legend: {\n' +
      '      display: true,\n' +
      '      position: "top",\n' +
      '    },\n' +
      '  },\n' +
      '  onClick(event, elements) {\n' +
      '    console.log(elements);\n' +
      '  },\n' +
      '};\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('javascript')
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('chartOptions')
    expect(symNames).toContain('plugins')
    expect(symNames).toContain('onClick')

    const onClickSym = result.symbols.find((s) => s.name === 'onClick')
    expect(onClickSym?.kind).toBe('method')

    const pluginsSym = result.symbols.find((s) => s.name === 'plugins')
    expect(pluginsSym?.kind).toBe('config')
    expect(pluginsSym?.lineEnd).toBeGreaterThan(pluginsSym?.lineStart ?? 0)
  })

  it('parses .tsx files with the JSX-aware tsx grammar, not plain typescript (regression: both extensions shared the typescript grammar, which errors on JSX and silently drops trailing symbols)', async () => {
    const file = write(
      'ItemList.tsx',
      [
        "import React from 'react'",
        '',
        'interface ItemListProps {',
        '  items: string[]',
        '}',
        '',
        'export function ItemList(props: ItemListProps) {',
        '  return (',
        '    <>',
        '      {props.items.map((item) => (',
        '        <div key={item} className="item">',
        '          <span>{item}</span>',
        '        </div>',
        '      ))}',
        '    </>',
        '  )',
        '}',
        '',
        'export function formatLabel(raw: string): string {',
        '  return raw.trim().toUpperCase()',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(file)
    expect(result.language).toBe('typescript')
    const names = result.symbols.map((s) => s.name)
    // Under the plain `typescript` grammar this JSX produces ERROR nodes and both functions are dropped entirely; only the tsx grammar recovers them.
    expect(names).toContain('ItemListProps')
    expect(names).toContain('ItemList')
    expect(names).toContain('formatLabel')
    const itemList = result.symbols.find((s) => s.name === 'ItemList')
    expect(itemList?.lineStart).toBe(7)
    expect(itemList?.lineEnd).toBe(17)
  })

  it('does not let a previously-parsed .tsx file poison the plain .ts grammar cache entry (regression: cache write used `lang` instead of `cacheKey`, so parsing a .tsx first stored the tsx grammar under the `typescript` key, corrupting every later .ts parse in the same process)', async () => {
    const tsxFile = write(
      'Poison.tsx',
      ['export function Poison() {', '  return <div>hi</div>', '}', ''].join('\n'),
    )
    await parseFile(tsxFile) // populate the cache under 'typescript:tsx'

    const tsFile = write(
      'assertion.ts',
      [
        'function foo(): number { return 1; }',
        'const x = <Foo>someValue;',
        'function bar(): number { return 2; }',
      ].join('\n'),
    )
    const result = await parseFile(tsFile)
    expect(result.language).toBe('typescript')
    const names = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    // Under the poisoned (tsx) grammar, `<Foo>someValue` is parsed as an unclosed JSX element, producing ERROR nodes that drop `bar` entirely.
    expect(names).toContain('foo')
    expect(names).toContain('bar')
  })

  it('excludes function-local variable declarations from the symbol index (regression: nested lexical_declaration walked unconditionally)', async () => {
    const file = write(
      'scope.ts',
      [
        'export const MODULE_CONST = 1',
        'export function validatedInt(raw: number): number {',
        '  const n = raw + 1',
        '  const tmp = n * 2',
        '  return tmp',
        '}',
        'export class C {',
        '  get tokensSaved(): number {',
        '    const local = this.x',
        '    return local',
        '  }',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('MODULE_CONST')
    expect(names).toContain('validatedInt')
    expect(names).toContain('tokensSaved')
    expect(names).not.toContain('n')
    expect(names).not.toContain('tmp')
    expect(names).not.toContain('local')
  })

  it('excludes a local named function declaration nested inside a function body from the symbol index (regression: only lexical declarations were scope-gated, not function_declaration)', async () => {
    const file = write(
      'nested_fn.ts',
      [
        'export function outer(): number {',
        '  function localHelper(): number {',
        '    return 1',
        '  }',
        '  return localHelper()',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    expect(names).toContain('outer')
    expect(names).not.toContain('localHelper')
  })

  it('excludes a local generator function declaration nested inside a function body from the symbol index (regression: isLocalFunction only checked node.type === function_declaration, so its sibling node type generator_function_declaration was never scope-gated and a local `function* gen() {}` leaked into the top-level index exactly like the plain function case this file already guards)', async () => {
    const file = write(
      'nested_generator.ts',
      [
        'export function outer(): number {',
        '  function* localGen() {',
        '    yield 1',
        '  }',
        '  return localGen().next().value',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    expect(names).toContain('outer')
    expect(names).not.toContain('localGen')
  })

  it('excludes a local generator function from the real indexFileSync -> symbols table path, while the real top-level generator still resolves (drives the REAL default worker/CLI entry point, not an injected callback)', () => {
    const dbPath = path.join(TMP, 'index.db')
    const file = write(
      'gen_e2e.ts',
      [
        'export function* topLevelGen() {',
        '  yield 1',
        '}',
        'export function outerE2e(): number {',
        '  function* localGenE2e() {',
        '    yield 2',
        '  }',
        '  return localGenE2e().next().value',
        '}',
      ].join('\n'),
    )
    indexFileSync(file, dbPath)
    const hits = querySymbols({ filePath: file }, dbPath)
    const names = hits.map((s) => s.name)
    expect(names).toContain('topLevelGen')
    expect(names).toContain('outerE2e')
    expect(names).not.toContain('localGenE2e')
  })

  it('indexes a classic (function(){...})() browser script instead of treating the whole file as one local scope (HAND-DERIVED: shape of a classic IIFE-wrapped dashboard script, from a user report)', async () => {
    const file = write(
      'dashboard.js',
      [
        '(function () {',
        "  'use strict';",
        '  const state = { charts: {} };',
        '  function updateChart1(data) {',
        "    const ctx = document.getElementById('chart1');",
        '  }',
        '  const renderDailyBaselineBar = (ctx, rows) => {',
        '    rows.forEach(function (row) {',
        '      ctx.fillRect(row.x, row.y, row.w, row.h);',
        '    });',
        '  };',
        '  window.Dashboard = {',
        '    init() {',
        '      updateChart1({ labels: [], datasets: [] });',
        '    },',
        '    refresh: function () {},',
        '  };',
        "  document.addEventListener('DOMContentLoaded', () => {",
        "    const legend = document.querySelector('#legend');",
        "    legend.addEventListener('click', function onLegendClick(e) {",
        '      if (e.target.dataset.series) { state.charts.c1.toggle(e.target.dataset.series); }',
        '    });',
        '    window.Dashboard.init();',
        '  });',
        '})();',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('updateChart1')
    expect(names).toContain('renderDailyBaselineBar')
    expect(names).toContain('state')
    expect(names.filter((n) => n === 'init')).toHaveLength(1)
    expect(names).not.toContain('onLegendClick')
  })

  it('indexes TS/JS class fields initialized with arrow functions, not data fields', async () => {
    const tsFile = write(
      'widget.ts',
      [
        'class Widget {',
        '  count = 0;',
        '  handleClick = () => { this.count++; };',
        '  render() { return null; }',
        '}',
        '',
      ].join('\n'),
    )
    const tsResult = await parseFile(tsFile)
    const tsNames = tsResult.symbols.map((s) => s.name)
    expect(tsNames).toContain('handleClick') // arrow class field — dropped pre-fix
    expect(tsNames).toContain('render') // regular method — already worked
    expect(tsNames).not.toContain('count') // plain data field — must stay unindexed

    const jsFile = write(
      'widget.js',
      ['class W {', '  onClick = () => {};', '  data = 5;', '}', ''].join('\n'),
    )
    const jsResult = await parseFile(jsFile)
    const jsNames = jsResult.symbols.map((s) => s.name)
    expect(jsNames).toContain('onClick') // JS field_definition arrow — dropped pre-fix
    expect(jsNames).not.toContain('data') // plain data field — must stay unindexed
  })

  it('extracts class definitions from a .py file', async () => {
    const file = write('b.py', 'class Widget:\n    def render(self):\n        pass\n')
    const result = await parseFile(file)
    expect(result.language).toBe('python')
    const cls = result.symbols.find((s) => s.kind === 'class')
    expect(cls?.name).toBe('Widget')
    // The method inside the class is recorded as a method, not a function.
    const method = result.symbols.find((s) => s.name === 'render')
    expect(method?.kind).toBe('method')
  })

  it('includes the decorator line(s) in a decorated function\'s line range and body', async () => {
    const file = write('decorated.py', "@app.route('/x')\ndef foo():\n    pass\n")
    const result = await parseFile(file)
    expect(result.language).toBe('python')
    const foo = result.symbols.find((s) => s.name === 'foo')
    // Regression: decorated_definition has no PY_KIND_BY_TYPE entry, so the symbol was built from the inner function_definition node alone — whose tree-sitter position starts at `def`, not the `@decorator` line above it. `read "file::foo"` then returned a body missing the decorator entirely.
    expect(foo?.kind).toBe('function')
    expect(foo?.lineStart).toBe(1)
    expect(foo?.lineEnd).toBe(3)
    expect(foo?.body.startsWith("@app.route('/x')")).toBe(true)
  })

  it('includes the decorator line(s) in a decorated TS method\'s line range and body', async () => {
    const file = write(
      'decorated.ts',
      'class Foo {\n  @Log()\n  @Cache\n  method() {\n    return 1\n  }\n}\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('typescript')
    const method = result.symbols.find((s) => s.name === 'method')
    // Regression: tree-sitter-typescript parses a method's `@decorator` as a standalone `decorator` sibling inside `class_body`, not a field wrapping `method_definition` (unlike a decorated class field, where the decorator IS a field on the node) — so the symbol built from the bare method_definition node started at `method()`, silently dropping both `@decorator` lines above it from `read`/`skeleton` output.
    expect(method?.kind).toBe('method')
    expect(method?.lineStart).toBe(2)
    expect(method?.lineEnd).toBe(6)
    expect(method?.body.startsWith('@Log()')).toBe(true)
  })

  it('stops the decorator walk-back at a preceding sibling method, not bleeding its body into a later decorated method', async () => {
    const file = write(
      'decorated2.ts',
      'class Foo {\n  @A()\n  one() {\n    return 1\n  }\n\n  @B()\n  two() {\n    return 2\n  }\n}\n',
    )
    const result = await parseFile(file)
    const one = result.symbols.find((s) => s.name === 'one')
    const two = result.symbols.find((s) => s.name === 'two')
    // Regression: a decorator walk-back that fails to stop at the first non-`decorator` sibling would consume the previous method (`one`, including its own decorator and body) into `two`'s range instead of stopping at `two`'s own `@B()`.
    expect(one?.lineStart).toBe(2)
    expect(one?.lineEnd).toBe(5)
    expect(two?.lineStart).toBe(7)
    expect(two?.lineEnd).toBe(10)
    expect(two?.body.startsWith('@B()')).toBe(true)
    expect(two?.body).not.toContain('one()')
  })

  it('labels a method defined inside a control-flow block in a class as a method', async () => {
    const file = write(
      'c.py',
      'class Widget:\n' +
        '    if True:\n' +
        '        def render(self):\n' +
        '            return 1\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('python')
    const method = result.symbols.find((s) => s.name === 'render')
    // `render` is inside an `if` block inside the class body — still a method.
    expect(method?.kind).toBe('method')
  })

  it('extracts a PEP 695 (Python 3.12) type alias, including a generic one, as a type symbol', async () => {
    const file = write(
      'aliases.py',
      'type IntList = list[int]\n' + 'type ListOrSet[T] = list[T] | set[T]\n' + 'def foo() -> IntList:\n' + '    return []\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('python')
    // Regression: type_alias_statement had no PY_KIND_BY_TYPE entry, and its name lives under a `left` field wrapping a `type` node (not the `name` field nodeName() reads everywhere else), so every PEP 695 `type X = ...` statement was silently invisible to the index.
    const simple = result.symbols.find((s) => s.name === 'IntList')
    expect(simple?.kind).toBe('type')
    const generic = result.symbols.find((s) => s.name === 'ListOrSet')
    expect(generic?.kind).toBe('type')
    const foo = result.symbols.find((s) => s.name === 'foo')
    expect(foo?.kind).toBe('function')
  })

  it('returns empty symbols for an unknown extension', async () => {
    const file = write('notes.unknownext', 'just some text\nnot code at all\n')
    const result = await parseFile(file)
    expect(result.language).toBe('unknown')
    expect(result.symbols).toEqual([])
  })

  it('returns a numeric duration and never throws on a missing file', async () => {
    const result = await parseFile(path.join(TMP, 'does-not-exist.ts'))
    expect(result.symbols).toEqual([])
    expect(typeof result.duration).toBe('number')
  })

  it('indexes C and C++ function symbols (names live in a declarator chain)', async () => {
    const cFile = write('sym.c', 'int helper(){ return 1; }\nint* driver(){ return helper(); }\n')
    const cResult = await parseFile(cFile)
    expect(cResult.language).toBe('c')
    expect(cResult.symbols.map((s) => s.name)).toContain('helper')
    expect(cResult.symbols.map((s) => s.name)).toContain('driver')

    const cppFile = write('sym.cpp', 'class Widget {\npublic:\n  int area() { return 4; }\n};\nvoid run(){ return; }\n')
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    // The free function and the method are both function_definition nodes.
    expect(cppResult.symbols.map((s) => s.name)).toContain('run')
    expect(cppResult.symbols.map((s) => s.name)).toContain('area')
    // The class itself still resolves via its name field.
    expect(cppResult.symbols.map((s) => s.name)).toContain('Widget')
  })

  it('indexes C and C++ named union definitions (kind union)', async () => {
    const cFile = write('u.c', 'union Value {\n  int i;\n  float f;\n};\nstruct Point { int x; };\n')
    const cResult = await parseFile(cFile)
    expect(cResult.language).toBe('c')
    const cUnion = cResult.symbols.find((s) => s.name === 'Value')
    expect(cUnion?.kind).toBe('union') // union_specifier — dropped pre-fix (no kind map entry)
    // The sibling struct still resolves, confirming the union addition didn't disturb it.
    expect(cResult.symbols.some((s) => s.name === 'Point' && s.kind === 'struct')).toBe(true)

    const cppFile = write('u.cpp', 'union Packet {\n  int i;\n  double d;\n};\n')
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    const cppUnion = cppResult.symbols.find((s) => s.name === 'Packet')
    expect(cppUnion?.kind).toBe('union') // union_specifier — dropped pre-fix
  })

  it('indexes C and C++ typedef aliases including the anonymous struct/enum/union form (kind type)', async () => {
    // The dominant real-world typedef idiom uses an anonymous tag, so the alias name lives only on the type_definition's declarator chain — every one of these was invisible pre-fix.
    const cFile = write(
      'td.c',
      [
        'typedef struct { int x; int y; } Point;',
        'typedef enum { RED, GREEN } Color;',
        'typedef union { int i; float f; } Value;',
        'typedef int (*Callback)(int, int);', // function-pointer declarator chain
        'typedef int MyInt;',
        'struct Bare { int z; };',
      ].join('\n') + '\n',
    )
    const cResult = await parseFile(cFile)
    expect(cResult.language).toBe('c')
    for (const alias of ['Point', 'Color', 'Value', 'Callback', 'MyInt']) {
      // All typedef aliases index as kind 'type' — every one dropped pre-fix (no type_definition entry).
      expect(cResult.symbols.some((s) => s.name === alias && s.kind === 'type')).toBe(true)
    }
    // The sibling non-typedef struct still resolves as 'struct', confirming the addition didn't disturb it.
    expect(cResult.symbols.some((s) => s.name === 'Bare' && s.kind === 'struct')).toBe(true)

    const cppFile = write('td.cpp', 'typedef struct { double re; double im; } Complex;\n')
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    expect(cppResult.symbols.some((s) => s.name === 'Complex' && s.kind === 'type')).toBe(true)
  })

  it('indexes C++11 alias declarations (using X = Y;) as kind type, including inside a namespace', async () => {
    // `using Alias = Type;` parses as alias_declaration, a distinct node type from type_definition (the `typedef` form above) -- CPP_KIND_BY_TYPE had no entry for it, so every C++11-style type alias was silently invisible to symbol/outline/skeleton/types, even though its `name` field resolves fine via the default nodeName() lookup (no special declarator-chain descent needed, unlike typedef's cTypedefAliasName).
    const cppFile = write(
      'alias.cpp',
      ['using MyAlias = int;', 'namespace Foo {', '  using Bar = double;', '}', ''].join('\n'),
    )
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    expect(cppResult.symbols.some((s) => s.name === 'MyAlias' && s.kind === 'type')).toBe(true)
    // Nested inside a namespace -- extractSimpleSymbols always recurses into children regardless of the parent's kind-map membership, so this must resolve as its own symbol too.
    expect(cppResult.symbols.some((s) => s.name === 'Bar' && s.kind === 'type')).toBe(true)
  })

  it('indexes C++ namespace definitions (kind namespace), including nested `A::B` form', async () => {
    // `namespace Foo { ... }` parses as namespace_definition, which had no CPP_KIND_BY_TYPE entry — the namespace itself was invisible to symbol/outline/skeleton even though its nested functions/classes still indexed (extractSimpleSymbols always recurses into children regardless of the parent's kind-map membership).
    const cppFile = write(
      'ns.cpp',
      ['namespace Foo {', '  void bar() {}', '  struct Baz {};', '}', 'namespace A::B {', '  int x;', '}', ''].join(
        '\n',
      ),
    )
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    const foo = cppResult.symbols.find((s) => s.name === 'Foo')
    expect(foo?.kind).toBe('namespace') // namespace_definition — dropped pre-fix (no kind map entry)
    // Nested `namespace A::B { ... }` — name lives on a nested_namespace_specifier, not a plain identifier.
    expect(cppResult.symbols.some((s) => s.name === 'A::B' && s.kind === 'namespace')).toBe(true)
    // Children inside the namespace still resolve, confirming the addition didn't disturb them.
    expect(cppResult.symbols.some((s) => s.name === 'bar' && s.kind === 'function')).toBe(true)
    expect(cppResult.symbols.some((s) => s.name === 'Baz' && s.kind === 'struct')).toBe(true)

    // An anonymous `namespace { ... }` has no name field — must not crash and must not emit a symbol with an empty/null name.
    const anonFile = write('ns_anon.cpp', 'namespace {\n  int hidden;\n}\n')
    const anonResult = await parseFile(anonFile)
    expect(anonResult.symbols.some((s) => s.kind === 'namespace' && !s.name)).toBe(false)
  })

  it('indexes C++ out-of-line method definitions (qualified_identifier declarator)', async () => {
    const cppFile = write(
      'methods.cpp',
      [
        'struct S { int x; };',
        'void S::doThing() {}',
        'int S::compute() { return 0; }',
        '',
      ].join('\n'),
    )
    const result = await parseFile(cppFile)
    expect(result.language).toBe('cpp')
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('doThing') // out-of-line method — dropped pre-fix
    expect(symNames).toContain('compute') // out-of-line method — dropped pre-fix
  })

  it('sniffs a .h file with C++ syntax and parses it with the cpp grammar, not the c grammar', async () => {
    const hFile = write(
      'widget.h',
      ['class Widget {', 'public:', '  int area() { return 4; }', '};', ''].join('\n'),
    )
    const result = await parseFile(hFile)
    expect(result.language).toBe('c') // stored Language stays 'c' for .h, same as tsx stays 'typescript'
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('Widget') // class_specifier -- only resolves under the cpp grammar
    expect(symNames).toContain('area')
  })

  it('parses a plain C .h file with the c grammar (no false-positive cpp routing)', async () => {
    const hFile = write('plain.h', 'int add(int a, int b);\n#define MAX 100\n')
    const result = await parseFile(hFile)
    expect(result.language).toBe('c')
    // The prototype indexes as a function (see the dedicated prototype test below) and a `#define` with a value indexes as a constant (tests/parser_cpp_macro_names.test.ts).
    expect(result.symbols.map((s) => [s.name, s.kind])).toEqual([['add', 'function'], ['MAX', 'constant']])
  })

  // Provenance: HAND-DERIVED from S/p52_probe/a2.h (a Linux-style C header); the words class/new/template are C++ keywords used as C identifiers.
  it('reads a C header whose comment and identifiers use C++ keywords with the C grammar', async () => {
    const hFile = write(
      'kw_comment.h',
      [
        '/* a plain C header. This class of helpers is public: use it freely. */',
        '#ifndef KW_H',
        '#define KW_H',
        'typedef struct Node { int v; } Node;',
        'struct Tree {',
        '  int depth;',
        '};',
        'int tree_depth(struct Tree *new);',
        'static inline int tree_new(struct Tree *new) {',
        '  int class = 1;',
        '  return new->depth + class;',
        '}',
        'int after_new(int template) {',
        '  return template;',
        '}',
        'SYSCALL_DEFINE3(read, unsigned int, fd, char __user *, buf, size_t, count)',
        '{',
        '  return 0;',
        '}',
        'PyAPI_FUNC(PyObject *) PyObject_Repr(PyObject *);',
        'PyAPI_FUNC(int) PyObject_Print(PyObject *, FILE *, int);',
        '#endif',
        '',
      ].join('\n'),
    )
    const result = await parseFile(hFile)
    const names = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['tree_depth', 'tree_new', 'after_new', 'PyObject_Repr', 'PyObject_Print']))
  })

  it('keeps reading a .h file with a real class as C++ even when a comment also names a class', async () => {
    const hFile = write(
      'real_class.h',
      ['// this class of helpers', 'class Widget {', 'public:', '  int area() { return 4; }', '};', ''].join('\n'),
    )
    const names = (await parseFile(hFile)).symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['Widget', 'area']))
  })

  // Provenance: HAND-DERIVED; the common `extern "C"`-less guard form of a header shared by C and C++, with a C-only macro around the return type.
  it('keeps the C reading of a C++-looking .h file when the cpp grammar cannot read it', async () => {
    const hFile = write(
      'guarded.h',
      [
        '#ifdef __cplusplus',
        'namespace guarded {',
        '#endif',
        'PyAPI_FUNC(int) guarded_one(int);',
        'PyAPI_FUNC(int) guarded_two(int);',
        'PyAPI_FUNC(int) guarded_three(int);',
        '#ifdef __cplusplus',
        '}',
        '#endif',
        '',
      ].join('\n'),
    )
    const names = (await parseFile(hFile)).symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['guarded_one', 'guarded_two', 'guarded_three']))
  })

  it('does not let a C++ keyword inside a string or a comment route a .h file to C++, and stays linear on a long unclosed comment', async () => {
    const hFile = write(
      'str_kw.h',
      ['const char *doc = "a class of things";', 'PyAPI_FUNC(int) str_macro(int);', 'int new_one(struct T *new);', '/* class Foo { public: ', 'x '.repeat(200000)].join('\n'),
    )
    const names = (await parseFile(hFile)).symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['str_macro', 'new_one']))
  })

  it('indexes bodiless C/C++ function prototypes (kind function) without false-positiving on variables or function-pointer variables', async () => {
    // Header files are almost entirely prototypes -- a `declaration` node, not `function_definition` (which requires a body). Every one of these was silently dropped pre-fix.
    const cFile = write(
      'proto.h',
      [
        'int add(int a, int b);', // plain prototype
        'int *make_widget(void);', // pointer return type -- wraps in pointer_declarator
        'extern void run(void);', // storage-class specifier prefix
        'int global_var;', // plain variable -- must NOT be indexed as a function
        'extern int gv2;', // extern variable -- must NOT be indexed as a function
        'int (*fp)(int);', // function-pointer VARIABLE -- must NOT be indexed as a function
        '',
      ].join('\n'),
    )
    const cResult = await parseFile(cFile)
    expect(cResult.language).toBe('c')
    const cNames = cResult.symbols.map((s) => s.name)
    for (const fn of ['add', 'make_widget', 'run']) {
      expect(cResult.symbols.some((s) => s.name === fn && s.kind === 'function')).toBe(true)
    }
    expect(cNames).not.toContain('global_var')
    expect(cNames).not.toContain('gv2')
    expect(cNames).not.toContain('fp')

    const cppFile = write('proto.hpp', 'void greet(const char *name);\n')
    const cppResult = await parseFile(cppFile)
    expect(cppResult.language).toBe('cpp')
    expect(cppResult.symbols.some((s) => s.name === 'greet' && s.kind === 'function')).toBe(true)
  })

  it('indexes Go type, const, var, and method symbols (names live on *_spec nodes)', async () => {
    const goFile = write(
      'sym.go',
      [
        'package main',
        '',
        'type Widget struct { x int }',
        'type Alias = Widget',
        'const MaxSize = 100',
        'var counter int',
        '',
        'func helper() int { return 1 }',
        'func (w Widget) Method() {}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(goFile)
    expect(result.language).toBe('go')
    const names = result.symbols.map((s) => s.name)
    // type/const/var names live on the nested *_spec nodes, not the declaration wrapper.
    expect(names).toContain('Widget')
    expect(names).toContain('Alias')
    expect(names).toContain('MaxSize')
    expect(names).toContain('counter')
    // The function already resolved; the method previously had no map entry.
    expect(names).toContain('helper')
    expect(names).toContain('Method')
  })

  it('indexes Go interface method signatures (method_elem, not a *_declaration node)', async () => {
    const goFile = write(
      'iface.go',
      [
        'package main',
        '',
        'type Reader interface {',
        '\tRead(p []byte) (n int, err error)',
        '\tClose() error',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(goFile)
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('Reader')
    // Interface method signatures parse as `method_elem`, a distinct node type from `method_declaration` (a concrete method with a receiver and body) -- without its own kind-map entry, every declared method of an interface was invisible to the index.
    expect(names).toContain('Read')
    expect(names).toContain('Close')
  })

  it('indexes TypeScript interface method/property signatures and abstract class method signatures (method_signature/property_signature/abstract_method_signature, distinct node types from method_definition -- no TSJS_KIND_BY_TYPE entry meant every interface member and abstract method was invisible to the index)', async () => {
    const file = write(
      'iface.ts',
      [
        'interface Reader {',
        '  read(len: number): string;',
        '  size: number;',
        '}',
        'abstract class Base {',
        '  abstract run(): void;',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(file)
    expect(result.language).toBe('typescript')
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('Reader')
    expect(names).toContain('Base')
    // Interface method signature (method_signature) -- dropped pre-fix.
    expect(names).toContain('read')
    // Interface property signature (property_signature) -- dropped pre-fix.
    expect(names).toContain('size')
    // Abstract class method signature (abstract_method_signature) -- dropped pre-fix.
    expect(names).toContain('run')
  })
  // Why didn't a test catch this: the test above asserts only the positive direction -- that an interface's members reach the index -- and its fixture contains no inline type literal at all, so the same kind-map entry over-firing on every anonymous object type had nothing to show up in. tree-sitter uses property_signature/method_signature for both, and 1438 phantom symbols in src/ were the result. This asserts the negative direction on the shapes that produce one.
  it('does not index members of an anonymous type literal (return/parameter/cast/variable annotations use the same property_signature node as an interface body, so the kind-map entry swept them in as top-level vars that no declaration backs)', async () => {
    const file = write(
      'anon.ts',
      [
        '/** Doc for pair. */',
        'export function pair(x: string): { alpha: string; beta: number } {',
        '  return { alpha: x, beta: 1 }',
        '}',
        'export function param(o: { pIn: string }): void { void o }',
        'export function cast(v: unknown): string[] {',
        "  return (v as { gamma: string }[]).map((r) => r.gamma)",
        '}',
        "const typed: { rho: string } = { rho: '' }",
        'export type Alias = { kept: string; keptFn(): void }',
        'type Nested = { outer: { inner: string } }',
        'export interface Iface { ifaceProp: string }',
        'export const use = [typed, pair, param, cast]',
        '',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)

    // Members of a named type are still definitions and stay indexed.
    expect(names).toContain('ifaceProp')
    expect(names).toContain('kept')
    expect(names).toContain('keptFn')
    // The declarations themselves are unaffected.
    expect(names).toContain('pair')
    expect(names).toContain('Alias')
    expect(names).toContain('Iface')

    // Anonymous literals: a return annotation, a parameter, a cast, and a variable's type.
    for (const phantom of ['alpha', 'beta', 'pIn', 'gamma', 'rho']) {
      expect(names).not.toContain(phantom)
    }
    // A literal nested inside a named alias is anonymous too: its container is the inner literal.
    expect(names).not.toContain('inner')
    expect(names).toContain('outer')

    // The phantoms also inherited the enclosing function's doc comment, because the docstring lookup walks up from the member's own line -- so `symbol alpha` printed pair's documentation. Nothing but pair itself may carry it now.
    const withPairDoc = result.symbols.filter((sym) => (sym.docstring ?? '').includes('Doc for pair'))
    expect(withPairDoc.map((sym) => sym.name)).toEqual(['pair'])
  })
  // A first cut of the rule above matched only `interface_body` and an `object_type` sitting directly under a `type_alias_declaration`. That dropped three shapes that are declarations: an overload/ambient class method signature (parent `class_body`), and any alias whose literal sits behind a type wrapper -- parentheses, a union, an array. The rule now climbs wrappers.
  it('keeps type members that a wrapper or a class body separates from their declaration (parenthesized, union, intersection, array and generic aliases, plus class overload and ambient method signatures)', async () => {
    const file = write(
      'wrapped.ts',
      [
        'export type Paren = ({ pField: string })',
        'export type Union = { uA: string } | { uB: string }',
        'export type Inter = { iA: string } & { iB: string }',
        'export type Arr = { aField: string }[]',
        'export type Gen = Promise<{ gField: string }>',
        'export declare class Ambient { ambientM(): number }',
        'export class Overloaded {',
        '  over(x: string): void',
        '  over(x: unknown): void { void x }',
        '}',
        'export function ret(): ({ retParen: string }) { return { retParen: 1 as never } }',
        "export const castParen = {} as ({ castField: string })",
        '',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)

    // Behind a wrapper, but still declared by a named alias.
    for (const kept of ['pField', 'uA', 'uB', 'iA', 'iB', 'aField', 'gField']) {
      expect(names).toContain(kept)
    }
    // Declared class members: an ambient method and an overload signature.
    expect(names).toContain('ambientM')
    expect(names).toContain('over')

    // Still anonymous: the wrapper chain ends at an annotation or an expression, not a declaration.
    expect(names).not.toContain('retParen')
    expect(names).not.toContain('castField')
  })
  it('indexes TypeScript namespace declarations (internal_module, kind namespace) -- no TSJS_KIND_BY_TYPE entry meant the namespace itself was invisible even though members nested inside it still indexed', async () => {
    const file = write(
      'ns.ts',
      [
        'namespace Utils {',
        '  export function helper(): void {}',
        '}',
        'declare module "my-module" {',
        '  export function fn(): void;',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)
    // `namespace Utils { ... }` parses as internal_module -- dropped pre-fix.
    expect(names).toContain('Utils')
    // Members nested inside the namespace already indexed fine (recursion doesn't depend on the parent's kind-map membership) -- confirms the fix doesn't disturb them.
    expect(names).toContain('helper')
    // `declare module "my-module" { ... }` parses as module -- dropped pre-fix. Its name field is a `string` node, so the quotes are part of `.text` (matches how a plain identifier name is captured verbatim elsewhere in this extractor -- no special-casing to strip them).
    expect(names).toContain('"my-module"')
  })

    it('excludes function-local var/const/type declarations from the Go index', async () => {
    const goFile = write(
      'locals.go',
      [
        'package main',
        '',
        'var topVar int',
        'const TopConst = 1',
        'type TopType struct{ a int }',
        '',
        'func foo() {',
        '\tvar localVar int',
        '\tconst localConst = 2',
        '\ttype localType struct{ b int }',
        '\ttype localIface interface{ LocalMethod() }',
        '\t_ = localVar',
        '\t_ = localConst',
        '}',
        '',
        'var handler = func() {',
        '\tvar closureVar int',
        '\t_ = closureVar',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(goFile)
    const names = result.symbols.map((s) => s.name)
    // Package-level declarations are still indexed.
    expect(names).toContain('topVar')
    expect(names).toContain('TopConst')
    expect(names).toContain('TopType')
    expect(names).toContain('foo')
    expect(names).toContain('handler')
    // Function-local and closure-local declarations are NOT indexed.
    expect(names).not.toContain('localVar')
    expect(names).not.toContain('localConst')
    expect(names).not.toContain('localType')
    expect(names).not.toContain('closureVar')
    // A function-local interface's methods must not leak into the index either, matching the exclusion of the interface type itself.
    expect(names).not.toContain('localIface')
    expect(names).not.toContain('LocalMethod')
  })


  it('records a turbofish call as a reference to the function it names', async () => {
    const rustFile = write(
      'turbofish.rs',
      [
        'fn load<T>(path: &str) -> T { unimplemented!() }',
        'fn plain(path: &str) {}',
        'fn run() {',
        '    let config = load::<Config>("a.toml");',
        '    plain("b.toml");',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    const names = result.refs.map((r) => r.name)
    // `load::<Config>(..)` wraps its callee in a generic_function node; a plain call beside it is the case that already worked.
    expect(names).toContain('load')
    expect(names).toContain('plain')
  })

  it('indexes Rust impl blocks by their implemented type (name lives on the type field)', async () => {
    const rustFile = write(
      'sym.rs',
      [
        'struct Widget { x: i32 }',
        'impl Widget { fn area(&self) -> i32 { self.x } }',
        'trait Drawable { fn draw(&self); }',
        'impl Drawable for Widget { fn draw(&self) {} }',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    // The impl blocks resolve their name from the `type` field, not `name`.
    const implNames = result.symbols.filter((s) => s.kind === 'impl').map((s) => s.name)
    expect(implNames).toContain('Widget')
    // The struct and trait still resolve via their name field.
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('Widget')
    expect(names).toContain('Drawable')
  })

  it('excludes function-local const from the Rust index but keeps nested items and associated consts', async () => {
    const rustFile = write(
      'rlocals.rs',
      [
        'const TOP: i32 = 1;',
        'struct Widget { x: i32 }',
        'impl Widget {',
        '    const ASSOC: i32 = 9;',
        '    fn area(&self) -> i32 {',
        '        const LOCAL_C: i32 = 5;',
        '        self.x + LOCAL_C',
        '    }',
        '}',
        'fn outer() {',
        '    const FN_LOCAL: i32 = 2;',
        '    struct NestedS { a: i32 }',
        '    fn inner() {}',
        '    let _ = FN_LOCAL;',
        '    let _ = NestedS { a: 0 };',
        '    inner();',
        '}',
        'let _g = || {',
        '    const CLOSURE_C: i32 = 3;',
        '    CLOSURE_C',
        '};',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    const names = result.symbols.map((s) => s.name)
    // Top-level and associated declarations stay indexed.
    expect(names).toContain('TOP')
    expect(names).toContain('Widget')
    expect(names).toContain('outer')
    expect(names).toContain('ASSOC')
    // Nested named items stay indexed, matching how the TS/JS extractor keeps nested classes and functions.
    expect(names).toContain('NestedS')
    expect(names).toContain('inner')
    // Function-local and closure-local consts are excluded.
    expect(names).not.toContain('LOCAL_C')
    expect(names).not.toContain('FN_LOCAL')
    expect(names).not.toContain('CLOSURE_C')
  })

  it('folds leading Rust attributes (#[derive], #[test], stacked attrs) into the symbol range', async () => {
    const rustFile = write(
      'attrs.rs',
      [
        '#[derive(Debug)]',
        '#[allow(dead_code)]',
        'struct Widget { x: i32 }',
        '',
        '#[test]',
        'fn check() { assert!(true); }',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    const widget = result.symbols.find((s) => s.name === 'Widget')
    expect(widget).toBeDefined()
    // The range starts at the earliest stacked attribute, not the `struct` keyword.
    expect(widget!.lineStart).toBe(1)
    expect(widget!.body).toContain('#[derive(Debug)]')
    expect(widget!.body).toContain('#[allow(dead_code)]')

    const check = result.symbols.find((s) => s.name === 'check')
    expect(check).toBeDefined()
    expect(check!.lineStart).toBe(5)
    expect(check!.body).toContain('#[test]')
  })

  it('indexes Rust module declarations (mod_item), including nested and body-less mods', async () => {
    const rustFile = write(
      'mods.rs',
      [
        'mod config {',
        '    pub fn load() {}',
        '    mod nested {',
        '        pub fn deep() {}',
        '    }',
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    fn check() {}',
        '}',
        '',
        'mod bare;',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const modules = result.symbols.filter((s) => s.kind === 'module').map((s) => s.name)
    // A top-level mod, a nested mod, a body-less `mod bare;`, and an attributed mod all index.
    expect(modules).toContain('config')
    expect(modules).toContain('nested')
    expect(modules).toContain('tests')
    expect(modules).toContain('bare')
    // The `#[cfg(test)]` attribute folds into the mod's range (starts at the attribute line).
    const testsMod = result.symbols.find((s) => s.name === 'tests' && s.kind === 'module')
    expect(testsMod!.lineStart).toBe(8)
    expect(testsMod!.body).toContain('#[cfg(test)]')
  })

  it('indexes Rust unbodied fn signatures (trait required methods and extern FFI declarations)', async () => {
    const rustFile = write(
      'sigs.rs',
      [
        'trait Repo {',
        '    fn find(&self, id: u32) -> u32;', // required method, no default body
        '    fn save(&mut self) {}', // default-bodied method (function_item) still indexes
        '}',
        '',
        'extern "C" {',
        '    fn abort() -> !;', // foreign-function declaration
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const fns = result.symbols.filter((s) => s.kind === 'function').map((s) => s.name)
    // Both the unbodied trait signature and the extern FFI declaration index as 'function'...
    expect(fns).toContain('find')
    expect(fns).toContain('abort')
    // ...alongside the default-bodied trait method, so a trait interface is fully discoverable.
    expect(fns).toContain('save')
    // The trait itself still indexes as before.
    expect(result.symbols.some((s) => s.name === 'Repo' && s.kind === 'trait')).toBe(true)
    // The signature's range covers its single declaration line.
    const find = result.symbols.find((s) => s.name === 'find')!
    expect(find.body).toContain('fn find(&self, id: u32) -> u32;')
  })

  it('indexes a Rust extern "C" foreign-module block with its ABI and #[link] attribute (regression: foreign_mod_item was absent, so the extern block itself never indexed and its FFI declaration lost its only source of ABI/link context when rendered standalone)', async () => {
    const rustFile = write(
      'ffi.rs',
      [
        '#[link(name = "c")]',
        'extern "C" {',
        '    fn abort() -> !;',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const extern = result.symbols.find((s) => s.kind === 'extern')
    expect(extern).toBeDefined()
    expect(extern!.name).toBe('extern "C"')
    // Starts at the #[link(...)] attribute line (matches the leadingRustAttributes convention already used for every other Rust item kind), not just the `extern "C"` keyword line.
    expect(extern!.lineStart).toBe(1)
    expect(extern!.body).toContain('#[link(name = "c")]')
    expect(extern!.body).toContain('extern "C"')
    // The FFI declaration inside still indexes as its own standalone 'function' symbol too.
    expect(result.symbols.some((s) => s.name === 'abort' && s.kind === 'function')).toBe(true)
  })

  it('indexes Rust macro_rules! declarative macros, including attributed and nested-in-fn ones', async () => {
    const rustFile = write(
      'macros.rs',
      [
        '#[macro_export]',
        'macro_rules! log_it {',
        '    ($msg:expr) => {',
        '        println!("{}", $msg);',
        '    };',
        '}',
        '',
        'fn helper() {',
        '    macro_rules! inner {', // a macro defined inside a fn body stays indexed (a definition, not a value binding)
        '        () => {};',
        '    }',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const macros = result.symbols.filter((s) => s.kind === 'macro').map((s) => s.name)
    expect(macros).toContain('log_it')
    // A macro nested in a function body is still indexed, mirroring nested fns/structs.
    expect(macros).toContain('inner')
    // The `#[macro_export]` attribute folds into the macro's range (starts at the attribute line).
    const logIt = result.symbols.find((s) => s.name === 'log_it' && s.kind === 'macro')!
    expect(logIt.lineStart).toBe(1)
    expect(logIt.body).toContain('#[macro_export]')
    expect(logIt.body).toContain('macro_rules! log_it')
  })

  it('indexes Rust static bindings (excluding function-local statics) and union definitions', async () => {
    const rustFile = write(
      'statics.rs',
      [
        'static GLOBAL_MAX: u32 = 100;',
        'pub static mut COUNTER: i64 = 0;',
        'union MyUnion { f1: u32, f2: f32 }',
        'fn compute() -> u32 {',
        '    static LOCAL_STATIC: u32 = 5;', // function-local static is excluded, like function-local const
        '    union LocalUnion { a: u8 }', // a union nested in a fn body stays indexed (type def, not a value binding)
        '    LOCAL_STATIC',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const statics = result.symbols.filter((s) => s.kind === 'static').map((s) => s.name)
    const unions = result.symbols.filter((s) => s.kind === 'union').map((s) => s.name)
    // Top-level statics (including `pub static mut`) index as kind 'static'.
    expect(statics).toContain('GLOBAL_MAX')
    expect(statics).toContain('COUNTER')
    // A `union` definition indexes as kind 'union'...
    expect(unions).toContain('MyUnion')
    // ...and stays indexed even when nested in a function body, mirroring nested structs/enums.
    expect(unions).toContain('LocalUnion')
    // A function-local `static` is excluded from the global index, matching function-local `const`.
    expect(result.symbols.map((s) => s.name)).not.toContain('LOCAL_STATIC')
  })

  it('indexes Rust trait associated types (the Iterator::Item / Deref::Target pattern)', async () => {
    const rustFile = write(
      'assoc_type.rs',
      [
        'trait Container {',
        '    type Item;', // unbodied associated type — distinct node from free-standing `type Alias = Foo;`
        '    fn get(&self) -> Self::Item;',
        '}',
        '',
        'trait WithDefault {',
        '    type Output = u32;', // associated type with a default
        '}',
        '',
        'type Alias = u32;', // free-standing type alias — already indexed via type_item, sanity check it still works alongside associated_type
        '',
      ].join('\n'),
    )
    const result = await parseFile(rustFile)
    expect(result.language).toBe('rust')
    const types = result.symbols.filter((s) => s.kind === 'type').map((s) => s.name)
    expect(types).toContain('Item')
    expect(types).toContain('Output')
    expect(types).toContain('Alias')
  })

  it('indexes Ruby classes, modules, methods, and singleton methods', async () => {
    const rubyFile = write(
      'sym.rb',
      [
        'class Widget',
        '  def area',
        '    42',
        '  end',
        '  def self.build',
        '    new',
        '  end',
        'end',
        '',
        'module Helpers',
        '  def run; end',
        'end',
        '',
        'def free_method; end',
        '',
      ].join('\n'),
    )
    const result = await parseFile(rubyFile)
    expect(result.language).toBe('ruby')
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('Widget') // class
    expect(names).toContain('Helpers') // module
    expect(names).toContain('area') // method
    expect(names).toContain('build') // singleton_method (def self.build)
    expect(names).toContain('run') // method inside module
    expect(names).toContain('free_method') // top-level method
  })

  it('indexes Java constructors, records, and annotation types', async () => {
    const javaFile = write(
      'Types.java',
      [
        'class Foo {',
        '  Foo() {}',
        '  Foo(int a) {}',
        '  void doThing() {}',
        '}',
        'record Point(int x, int y) {}',
        '@interface MyAnno { }',
        '',
      ].join('\n'),
    )
    const result = await parseFile(javaFile)
    expect(result.language).toBe('java')
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('Point') // record_declaration — dropped pre-fix
    expect(symNames).toContain('MyAnno') // annotation_type_declaration — dropped pre-fix
    // constructor_declaration: 'Foo' = the class plus 2 constructors post-fix (1 pre-fix)
    expect(symNames.filter((n) => n === 'Foo').length).toBeGreaterThanOrEqual(2)
  })

  it('indexes Java annotation type elements (the members of an @interface)', async () => {
    // An annotation type's members (`String value() default "";`) parse as a distinct `annotation_type_element_declaration` node -- NOT `method_declaration`, even though it is a signature-shaped declaration like an interface method. Absent from JAVA_KIND_BY_TYPE, every annotation member was silently invisible to the index even though the annotation type itself (`annotation_type_declaration`) indexed fine.
    const javaFile = write(
      'MyAnno.java',
      [
        '@interface MyAnno {',
        '  String value() default "";',
        '  int count();',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(javaFile)
    expect(result.language).toBe('java')
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('MyAnno') // annotation_type_declaration
    expect(symNames).toContain('value') // annotation_type_element_declaration — dropped pre-fix
    expect(symNames).toContain('count') // annotation_type_element_declaration — dropped pre-fix
  })

  it('retains Spring annotations in Java class and method symbol bodies', async () => {
    const javaFile = write(
      'Controller.java',
      [
        '@RestController',
        'public class Controller {',
        '  @GetMapping("/items")',
        '  @Transactional',
        '  public String list() {',
        '    return "ok";',
        '  }',
        '}',
        '',
      ].join('\n'),
    )
    const result = await parseFile(javaFile)
    const controller = result.symbols.find((s) => s.name === 'Controller')
    const list = result.symbols.find((s) => s.name === 'list')
    expect(controller?.body).toContain('@RestController')
    expect(list?.body).toContain('@GetMapping("/items")')
    expect(list?.body).toContain('@Transactional')
  })

  it('indexes Java sealed interfaces, enums, records, and nested classes', async () => {
    const javaFile = write(
      'Event.java',
      [
        'public sealed interface Event permits Created {',
        '  record Payload(String id) {}',
        '}',
        'final class Created implements Event {}',
        'enum State { READY, DONE; }',
        'class Outer {',
        '  static class Inner {',
        '    Inner() {}',
        '  }',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(javaFile)
    const names = result.symbols.map((s) => s.name)
    expect(names).toEqual(expect.arrayContaining(['Event', 'Payload', 'Created', 'State', 'Outer', 'Inner']))
    expect(names.filter((name) => name === 'Inner').length).toBeGreaterThanOrEqual(2)
  })

  it('attributes Java record and enum initializer references to their containing type', async () => {
    const file = write(
      'JavaScopes.java',
      [
        'class Factory {',
        '  static Factory create() { return new Factory(); }',
        '}',
        'record Box(String value) {',
        '  static Factory DEFAULT = Factory.create();',
        '}',
        'enum Mode {',
        '  READY;',
        '  static Factory DEFAULT = Factory.create();',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(file)
    const createRefs = result.refs.filter((ref) => ref.name === 'create')
    expect(createRefs.map((ref) => ref.context)).toEqual(['Box', 'Mode'])
  })

  it('keeps base HTML heading/id symbols alongside lwc:ref/c-* extraction for an LWC template', async () => {
    const lwcDir = path.join(TMP, 'force-app', 'main', 'default', 'lwc', 'checkoutPanel')
    fs.mkdirSync(lwcDir, { recursive: true })
    const file = path.join(lwcDir, 'checkoutPanel.html')
    fs.writeFileSync(
      file,
      '<template>\n' +
        '  <h2 id="panel-title">Checkout</h2>\n' +
        '  <div lwc:ref="panel"><c-line-item></c-line-item></div>\n' +
        '</template>\n',
    )
    const result = await parseFile(file)
    expect(result.language).toBe('html')
    const symNames = result.symbols.map((s) => s.name)
    expect(symNames).toContain('Checkout') // base HTML heading — dropped pre-fix
    expect(symNames).toContain('panel-title') // base HTML anchor-id — dropped pre-fix
    expect(symNames).toContain('panel') // lwc_ref, still present
  })
})

describe('parseFile', () => {
  it('extracts correct line ranges for individual variables in variable_declarator (regression: parent vs child node)', async () => {
    const file = write(
      'vars.ts',
      'const x = 1, y = 2, z = 3;\n',
    )
    const result = await parseFile(file)
    const variables = result.symbols.filter((s) => s.kind === 'variable')
    expect(variables.length).toBe(3)
    variables.forEach((v) => {
      expect(v.lineStart).toBe(1)
      expect(v.lineEnd).toBe(1)
    })
  })

  it('extracts JSON properties at top level (regression: depthAtLineStart check)', async () => {
    const file = write(
      'config.json',
      JSON.stringify({
        'name': 'myapp',
        'nested': {
          'key': 'value',
        },
      }, null, 2),
    )
    const result = await parseFile(file)
    const properties = result.symbols.filter((s) => s.kind === 'property')
    const names = properties.map((p) => p.name)
    expect(names).toContain('name')
    expect(names).toContain('nested')
  })

  it('counts newlines between a JSON key and its colon when computing lineEnd (regression: only the colon-to-value gap was counted, undercounting lineEnd when the key and colon are on different lines)', async () => {
    const file = write(
      'nlkey.json',
      ['{', '  "key"', ': "value on next-next line"', '}', ''].join('\n'),
    )
    const result = await parseFile(file)
    const key = result.symbols.find((s) => s.kind === 'property' && s.name === 'key')
    expect(key?.lineStart).toBe(2)
    expect(key?.lineEnd).toBe(3)
  })

  it('extracts Dockerfile directives in lowercase (regression: case-insensitive keywords)', async () => {
    const file = write(
      'Dockerfile',
      'FROM ubuntu:20.04\n' +
      'RUN apt-get update\n' +
      'COPY ./app /app\n' +
      'ENV NODE_ENV=production\n' +
      'CMD ["node", "server.js"]\n',
    )
    const result = await parseFile(file)
    const directives = result.symbols.filter((s) => s.kind === 'directive')
    expect(directives.length).toBe(5)
  })

  it('extracts individual bindings from destructuring declarations (not a junk pattern-named symbol)', async () => {
    const file = write(
      'destructure.ts',
      'const { alpha, beta } = obj;\nconst [first, second] = arr;\nconst { a: b } = obj;\nconst plain = 5;\nconst fn = () => {};\n',
    )
    const result = await parseFile(file)
    const names = result.symbols.map((s) => s.name)
    // Real bindings are indexed:
    expect(names).toContain('alpha')
    expect(names).toContain('beta')
    expect(names).toContain('first')
    expect(names).toContain('second')
    expect(names).toContain('b')        // `const { a: b }` binds the value `b`
    expect(names).not.toContain('a')    // ...not the key `a`
    // Junk pattern-named symbols are gone:
    expect(names).not.toContain('{ alpha, beta }')
    expect(names).not.toContain('[first, second]')
    // Controls (unchanged behavior):
    expect(names).toContain('plain')
    const fnSym = result.symbols.find((s) => s.name === 'fn')
    expect(fnSym?.kind).toBe('function')   // arrow bound to a single identifier stays a 'function'
  })
})

describe('parseFile reference extraction', () => {
  // S3 regression: esbuild injects a `__name(fn, "name")` wrapper call around every named function/class in its output when a target needs runtime name-preservation (e.g. a CJS target, or `keepNames`) -- a real, non-hand-written artifact confirmed present in an indexed aws-cdk checkout's `*.snapshot/asset.*.bundle/index.js` files. Indexing it as a ref pollutes `callers`/`refs` queries for the name `__name` with thousands of unrelated bundle call-sites that name no in-project symbol. writeParseResult (the single universal DB-write funnel for all parsed refs, confirmed via the "single choke point" comment on its symbols-insert loop) now drops any ref named `__name` via COMPILER_ARTIFACT_REF_NAMES. This must not become a general stoplist for legitimate identifiers -- so alongside the exclusion, assert a normal real call-site ref (a positive control) still survives the same indexing pass.
  it('excludes esbuild-injected __name() wrapper calls from the refs table while a real call-site ref still resolves (drives the REAL indexFileSync -> refs table path)', () => {
    const dbPath = path.join(TMP, 'index.db')
    const file = write(
      'esbuild_artifact.ts',
      [
        'function realHelper(): number {',
        '  return 1',
        '}',
        '__name(realHelper, "realHelper");',
        'export function driverE2e(): number {',
        '  return realHelper()',
        '}',
      ].join('\n'),
    )
    indexFileSync(file, dbPath)
    const artifactRefs = queryRefs({ name: '__name', filePath: file }, dbPath)
    expect(artifactRefs.length).toBe(0)
    const realRefs = queryRefs({ name: 'realHelper', filePath: file }, dbPath)
    expect(realRefs.length).toBeGreaterThan(0)
  })

  it('extracts call-site refs with the enclosing caller in context (.ts)', async () => {
    const file = write(
      'callers.ts',
      'function helper(): number {\n' +
        '  return 1\n' +
        '}\n' +
        'export function driver(): number {\n' +
        '  return helper() + helper()\n' +
        '}\n',
    )
    const result = await parseFile(file)
    // The defect: refs was hard-coded to []. With extraction wired in, the call to `helper` inside `driver` must be captured, attributed to `driver`. 1, not 2: extractRefs's dedup key is (name, line) without column, so both `helper()` calls on line 5 collapse into a single recorded ref rather than one per call-site.
    expect(result.refs.length).toBe(1)
    const helperRef = result.refs.find((r) => r.name === 'helper')
    expect(helperRef).toBeDefined()
    expect(helperRef?.context).toBe('driver')
    expect(helperRef?.filePath).toBe(file)
    expect(helperRef?.line).toBe(5)
  })

  it('attributes a method call to its enclosing method name (.ts)', async () => {
    const file = write(
      'klass.ts',
      'class Service {\n' +
        '  run(): void {\n' +
        '    this.helper()\n' +
        '  }\n' +
        '  helper(): void {}\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'helper')
    expect(ref?.context).toBe('run')
  })

  it('extracts call-site refs from a .py file with the enclosing def in context', async () => {
    const file = write(
      'callers.py',
      'def helper():\n' +
        '    return 1\n' +
        'def driver():\n' +
        '    return helper()\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'helper')
    expect(ref?.context).toBe('driver')
  })

  it('resolves the enclosing function for a C call (name lives in a declarator chain)', async () => {
    const file = write(
      'callers.c',
      'int helper(){ return 1; }\n' +
        'int* driver(){ return helper(); }\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'helper')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
  })

  it('resolves C++ namespace-qualified call sites (qualified_identifier) in refs', async () => {
    const cppFile = write(
      'qcall.cpp',
      [
        'void f() {',
        '  std::sort(0, 0);',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(cppFile)
    expect(result.language).toBe('cpp')
    const refNames = result.refs.map((r) => r.name)
    // Pre-fix: qualified_identifier (std::sort) would return null, so 'sort' would not appear Post-fix: qualified_identifier returns lastSegment('std::sort') = 'sort'
    expect(refNames).toContain('sort')
  })

  it('resolves C++ templated call sites to the bare callee name in refs', async () => {
    const cppFile = write(
      'tcall.cpp',
      [
        'void f() {',
        '  auto a = std::make_unique<Foo>(1);',
        '  auto b = tmpl<int>(2);',
        '  auto c = obj.meth<int>(3);',
        '}',
      ].join('\n'),
    )
    const result = await parseFile(cppFile)
    expect(result.language).toBe('cpp')
    const refNames = result.refs.map((r) => r.name)
    // Fixture provenance: HAND-DERIVED. The three call shapes are ordinary C++ written by hand; the expected names are the source-level callee identifiers, not anything read off calleeName. The node types they produce (template_function under a qualified_identifier, a bare template_function, and a template_method under a field_expression) were confirmed by parsing this exact text with tree-sitter-cpp.
    expect(refNames).toContain('make_unique')
    expect(refNames).toContain('tmpl')
    expect(refNames).toContain('meth')
    // The template argument list must never be glued onto the recorded name, or no lookup of the real callee can match it.
    expect(refNames).not.toContain('make_unique<Foo>')
    expect(refNames).not.toContain('meth<int>')
  })

  it('strips the template keyword and argument list off a C++ dependent member call', async () => {
    const cppFile = write(
      'tdep.cpp',
      ['struct Foo { ~Foo(); template<class T> void meth(T); };', 'Foo::~Foo() {}', 'void f(Foo* o, Foo& r) {', '  o->~Foo();', '  r.template meth<int>(3);', '}'].join('\n'),
    )
    const result = await parseFile(cppFile)
    expect(result.language).toBe('cpp')
    const refNames = result.refs.map((r) => r.name)
    // Fixture provenance: HAND-DERIVED. `r.template meth<int>(3)` parses to field_expression -> dependent_name(template, template_method(field_identifier meth)), confirmed by dumping this exact text through tree-sitter-cpp; the whole spelling used to be recorded verbatim, and no symbol is ever written under that name.
    expect(refNames).toContain('meth')
    expect(refNames).not.toContain('template meth<int>')
    // The destructor goes through the same field_expression fallback and must keep its name, because that is the name its own definition is indexed under.
    expect(refNames).toContain('~Foo')
    expect(result.symbols.map((s) => s.name)).toContain('~Foo')
  })

  it('records a C++ dependent operator call under the name the operator is defined as', async () => {
    const cppFile = write(
      'topr.cpp',
      ['struct Fun { template<class U> U operator()(U); };', 'template<class U> U Fun::operator()(U) { return U{}; }', 'template<class T> void f(T& r) { r.template operator()<int>(3); }'].join('\n'),
    )
    const result = await parseFile(cppFile)
    // Fixture provenance: HAND-DERIVED. Dumping this exact text through tree-sitter-cpp gives field_expression -> dependent_name(template, template_method(operator_name "operator()", template_argument_list "<int>")); the operator_name node had no case, so the name resolved to null and the field text was recorded whole.
    const refNames = result.refs.map((r) => r.name)
    expect(refNames).toContain('operator()')
    expect(refNames).not.toContain('template operator()<int>')
    // The assertion above is only worth anything if the definition is indexed under the same spelling, which is what makes the ref resolvable rather than merely tidier.
    expect(result.symbols.map((s) => s.name)).toContain('operator()')
  })

  it('records a C++ constructor reached through new, the way it already does for TypeScript and Java', async () => {
    const cppFile = write(
      'tnew.cpp',
      ['void f() {', '  auto a = new Bar(7);', '  auto b = new Ns::Qux();', '  auto c = new Foo<int>(1);', '}'].join('\n'),
    )
    const result = await parseFile(cppFile)
    expect(result.language).toBe('cpp')
    const refNames = result.refs.map((r) => r.name)
    // Fixture provenance: HAND-DERIVED. Three ordinary `new` forms written by hand; the expected names are the source-level type identifiers, not anything read off calleeName. Their node shapes (new_expression whose `type` field is a type_identifier, a qualified_identifier, and a template_type wrapping the identifier) were confirmed by parsing this exact text with tree-sitter-cpp. `new_expression` was absent from the cpp entry of CALL_TYPES_BY_LANG, so all three recorded nothing at all while the same construct in TypeScript recorded a ref -- and the empty-result note the refs command prints tells the reader that `new` IS indexed, which made the gap read as an honest no-match.
    expect(refNames).toContain('Bar')
    expect(refNames).toContain('Qux')
    expect(refNames).toContain('Foo')
    // The qualifier and the template argument list must never be glued onto the recorded name, or no lookup of the real type can match it.
    expect(refNames).not.toContain('Ns::Qux')
    expect(refNames).not.toContain('Foo<int>')
  })

  // Regression: REF_NOISE_BY_LANG only defined a builtin-noise filter for typescript/python, so go/rust/c/cpp/ruby's bare-identifier stdlib/language builtins (fmt-adjacent bare calls like Go's len/println, Rust's println!/vec! macros, C's printf/malloc) were never filtered out of refs, unlike TS's bare parseInt/setTimeout or Python's bare print/len -- an asymmetric gap in an already-documented mechanism, not a difference in design intent.
  it('filters bare Go builtins (len, println) out of refs but keeps a real helper call', async () => {
    const file = write(
      'noise.go',
      'package main\n' +
        'func helper() int { return 1 }\n' +
        'func driver() {\n' +
        '  s := make([]int, 0)\n' +
        '  println(len(s))\n' +
        '  helper()\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const refNames = result.refs.map((r) => r.name)
    expect(refNames).not.toContain('println')
    expect(refNames).not.toContain('len')
    expect(refNames).not.toContain('make')
    expect(refNames).toContain('helper')
  })

  it('filters bare Rust macros (println!, vec!) out of refs but keeps a real helper call', async () => {
    const file = write(
      'noise.rs',
      'fn helper() -> i32 { 1 }\n' +
        'fn driver() {\n' +
        '  let v = vec![1, 2, 3];\n' +
        '  let h = helper();\n' +
        '  println!("{:?} {}", v, h);\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const refNames = result.refs.map((r) => r.name)
    expect(refNames).not.toContain('println')
    expect(refNames).not.toContain('vec')
    expect(refNames).toContain('helper')
  })

  it('filters bare C stdlib builtins (printf, malloc) out of refs but keeps a real helper call', async () => {
    const file = write(
      'noise.c',
      'int helper(){ return 1; }\n' +
        'void driver(){\n' +
        '  int* p = malloc(sizeof(int));\n' +
        '  printf("%d\n", helper());\n' +
        '  free(p);\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const refNames = result.refs.map((r) => r.name)
    expect(refNames).not.toContain('printf')
    expect(refNames).not.toContain('malloc')
    expect(refNames).not.toContain('free')
    expect(refNames).toContain('helper')
  })

  // Regression: extractRefs only walked call-site node types (call_expression/new_expression), so a symbol used only in a "value position" -- passed as a callback, assigned to a variable, stored as an object-literal value -- was invisible to the refs table. That made `dead` report a false positive (the symbol looked unreferenced despite real usage) and made `refs`/`callers` under-report genuine usages.
  it('captures a function passed as a bare callback argument (value position, not a call site)', async () => {
    const file = write(
      'callback-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(arr: number[]): number[] {\n' +
        '  return arr.map(myHelperFunction)\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  it('captures a function assigned to a variable (value position, not a call site)', async () => {
    const file = write(
      'assignment-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(): unknown {\n' +
        '  const x = myHelperFunction\n' +
        '  return x\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  it('captures a function stored as an object-literal value (value position, not a call site)', async () => {
    const file = write(
      'object-value-ref.ts',
      'function myHelperFunction(): void {}\n' +
        'export function driver(): unknown {\n' +
        '  return { onClick: myHelperFunction }\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
  })

  // Regression: a required_parameter/optional_parameter node's `value` field (the default value expression) was never walked by valueRefIdentifiers, so a symbol used only as a default parameter value -- e.g. `requeue: (a: string) => void = requeueDirtyPath` in worker.ts -- was invisible to the refs table and `dead` reported a false positive despite real usage.
  it('captures a function used as a default parameter value (value position, not a call site)', async () => {
    const file = write(
      'default-param-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(cb: (x: number) => number = myHelperFunction): number {\n' +
        '  return cb(1)\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(4)
  })

  // Regression: argument_list's namedChildren case only matched a bare `identifier` child, so a Python keyword argument's nested value (foo(on_page=myHelperFunction)) -- a keyword_argument node with its own `value` field -- was never walked, making `dead` report a real callback-by-keyword-argument usage (e.g. convert_patent_pdf.py's `add_page_number` passed as `onFirstPage=add_page_number`) as a false-positive dead symbol.
  it('captures a function passed as a Python keyword argument value (value position, not a bare argument)', async () => {
    const file = write(
      'keyword-arg-ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        '\n' +
        'def driver():\n' +
        '    return foo(on_page=my_helper_function)\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: a call whose callee is a parenthesized `??`/`||`/`&&` fallback expression, e.g. `(override ?? myHelperFunction)(x)`, has no calleeName() match (the callee isn't a bare identifier/member_expression) and no valueRefIdentifiers case walked binary_expression's operands either -- so a symbol used only as the fallback side of such an expression was invisible to refs (found live: src/parser.ts's own `extractWithRegex`, used as `(NO_TREE_SITTER_EXTRACTORS[language] ?? extractWithRegex)(content, filePath)`).
  it('captures a function used as the fallback side of a ?? expression, including when the expression itself is called', async () => {
    const file = write(
      'nullish-fallback-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(override: ((x: number) => number) | undefined, x: number): number {\n' +
        '  return (override ?? myHelperFunction)(x)\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: array-literal elements had no valueRefIdentifiers case, so a symbol used only as an entry in an array literal (const handlers = [myHelperFunction]) was invisible to refs.
  it('captures a function used as an array-literal element (value position, not a call site)', async () => {
    const file = write(
      'array-literal-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(): ((x: number) => number)[] {\n' +
        '  return [myHelperFunction]\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: array-literal elements in Python (a `list` node) had the same gap.
  it('captures a function used as a Python list-literal element (value position, not a call site)', async () => {
    const file = write(
      'list-literal-ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        '\n' +
        'def driver():\n' +
        '    return [my_helper_function]\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: ternary consequence/alternative branches had no valueRefIdentifiers case, so a symbol used only as one branch of a ternary (const fn = cond ? myHelperFunction : other) was invisible to refs.
  it('captures a function used as a ternary branch (value position, not a call site)', async () => {
    const file = write(
      'ternary-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'function otherFn(x: number): number {\n' +
        '  return x - 1\n' +
        '}\n' +
        'export function driver(cond: boolean): (x: number) => number {\n' +
        '  return cond ? myHelperFunction : otherFn\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(8)
  })

  // Regression: Python's conditional_expression (a if cond else b) has the same gap.
  it('captures a function used as a Python conditional-expression branch (value position, not a call site)', async () => {
    const file = write(
      'conditional-expr-ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        '\n' +
        'def other_fn(x):\n' +
        '    return x - 1\n' +
        '\n' +
        'def driver(cond):\n' +
        '    return my_helper_function if cond else other_fn\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(8)
  })

  // Regression: a class field initializer (public_field_definition's value field) had no valueRefIdentifiers case, so a symbol used only as a class field's initial value (class C { handler = myHelperFunction }) was invisible to refs.
  it('captures a function used as a class field initializer (value position, not a call site)', async () => {
    const file = write(
      'class-field-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export class Driver {\n' +
        '  handler = myHelperFunction\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('Driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: a bare-identifier return statement (return myHelperFunction) had no valueRefIdentifiers case, since neither grammar names the returned expression a field.
  it('captures a function used as a bare-identifier return value (value position, not a call site)', async () => {
    const file = write(
      'bare-return-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(): (x: number) => number {\n' +
        '  return myHelperFunction\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: Python's bare-identifier return has the same gap.
  it('captures a function used as a Python bare-identifier return value (value position, not a call site)', async () => {
    const file = write(
      'bare-return-ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        '\n' +
        'def driver():\n' +
        '    return my_helper_function\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: a destructuring default (object_assignment_pattern's `right` field) had no valueRefIdentifiers case, so a symbol used only as a destructured default (const { cb = myHelperFunction } = opts) was invisible to refs.
  it('captures a function used as an object-destructuring default (value position, not a call site)', async () => {
    const file = write(
      'destructure-default-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(opts: { cb?: (x: number) => number }): (x: number) => number {\n' +
        '  const { cb = myHelperFunction } = opts\n' +
        '  return cb\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: an array-destructuring default (assignment_pattern's `right` field) has the same gap.
  it('captures a function used as an array-destructuring default (value position, not a call site)', async () => {
    const file = write(
      'array-destructure-default-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(arr: ((x: number) => number)[]): (x: number) => number {\n' +
        '  const [cb = myHelperFunction] = arr\n' +
        '  return cb\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  // Regression: a template-literal interpolation (template_substitution's sole namedChild) had no valueRefIdentifiers case, so a symbol used only as a template interpolation (`value: ${myHelperFunction}`) was invisible to refs.
  it('captures a function used inside a template-literal interpolation (value position, not a call site)', async () => {
    const file = write(
      'template-literal-ref.ts',
      'function myHelperFunction(x: number): number {\n' +
        '  return x + 1\n' +
        '}\n' +
        'export function driver(): string {\n' +
        '  return `fn: ${myHelperFunction}`\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
    expect(ref?.line).toBe(5)
  })

  it('captures a base class named in an extends clause (value position, not a call site)', async () => {
    const file = write(
      'extends-clause-ref.ts',
      'export abstract class BaseFilter {\n' +
        '  abstract run(): void\n' +
        '}\n' +
        'export class ConcreteFilter extends BaseFilter {\n' +
        '  run(): void {}\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'BaseFilter')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('ConcreteFilter')
    expect(ref?.line).toBe(4)
  })

  it('captures the object of a member-expression base in an extends clause (e.g. extends ns.Base)', async () => {
    const file = write(
      'extends-member-ref.ts',
      'import * as ns from \'./ns.js\'\n' +
        'export class ConcreteFilter extends ns.BaseFilter {\n' +
        '  run(): void {}\n' +
        '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'ns')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('ConcreteFilter')
    expect(ref?.line).toBe(2)
  })

  // Regression: the two class-shaped value positions were matched by their TypeScript node names only, and JavaScript is a separate grammar module that spells both differently -- a class field is `field_definition` rather than `public_field_definition`, and a base class sits directly under `class_heritage` with no `extends_clause` wrapper at all. So both branches were dead on every .js file, and a base class or field-initialized helper used only from JavaScript looked completely unreferenced: `refs` returned nothing and `dead` called it a false positive. Every value-position test above uses a .ts fixture, which is exactly how this survived them all, so these two assert the .js and .ts spellings side by side rather than .js alone.
  it.each([
    ['js', 'extends-heritage-ref.js'],
    ['ts', 'extends-heritage-ref.ts'],
  ])('captures a base class in an extends clause for %s, not just one grammar', async (_lang, name) => {
    const file = write(
      name,
      'export class BaseFilter {}\n' + 'export class ConcreteFilter extends BaseFilter {\n' + '  run() {}\n' + '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'BaseFilter')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('ConcreteFilter')
    expect(ref?.line).toBe(2)
  })

  it.each([
    ['js', 'field-init-ref.js'],
    ['ts', 'field-init-ref.ts'],
  ])('captures a class field initializer for %s, not just one grammar', async (_lang, name) => {
    const file = write(
      name,
      'export function myHelperFunction() {}\n' + 'export class Widget {\n' + '  handler = myHelperFunction\n' + '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'myHelperFunction')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('Widget')
    expect(ref?.line).toBe(3)
  })

  // The member-expression base has the same two spellings, and the JS one reaches the object through class_heritage rather than extends_clause, so it is worth its own pair: a fix that handled only the bare-identifier base would still drop `ns` on every .js file.
  it.each([
    ['js', 'extends-member-heritage-ref.js'],
    ['ts', 'extends-member-heritage-ref.ts'],
  ])('captures the object of a member-expression base for %s', async (_lang, name) => {
    const file = write(
      name,
      "import * as ns from './ns.js'\n" + 'export class ConcreteFilter extends ns.BaseFilter {\n' + '  run() {}\n' + '}\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'ns')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('ConcreteFilter')
    expect(ref?.line).toBe(2)
  })

  // Regression: value-position extraction matched a bare `identifier` child and nothing else, so a type-only or grouping wrapper between the position and the name dropped the reference entirely, and several ordinary value positions had no branch at all. Each row below was confirmed missing against the built binary before the fix: `refs` answered "No references found" for a symbol that is plainly used on the line above. Every node type and field name here was checked against the real grammar first, since a branch naming a node type that grammar never emits is silently dead rather than wrong, which is the failure the .js/.ts pairs above already had to catch once.
  it.each([
    ['object shorthand', 'shorthand-ref.js', 'export function myHelperFunction() {}\nexport const o = { myHelperFunction }\n'],
    ['decorator (TS)', 'decorator-ref.ts', 'export function myHelperFunction(x: unknown): unknown {\n  return x\n}\n@myHelperFunction\nexport class Decorated {}\n'],
    ['as-expression', 'as-ref.ts', 'export function myHelperFunction(): void {}\nexport const a = myHelperFunction as unknown\n'],
    ['satisfies-expression', 'satisfies-ref.ts', 'export function myHelperFunction(): void {}\nexport const a = myHelperFunction satisfies () => void\n'],
    ['non-null assertion', 'nonnull-ref.ts', 'export function myHelperFunction(): void {}\nexport const a = myHelperFunction!\n'],
    ['parenthesized value', 'paren-ref.js', 'export function myHelperFunction() {}\nexport const a = (myHelperFunction)\n'],
    ['awaited value', 'await-ref.ts', 'export function myHelperFunction(): void {}\nexport async function driver(): Promise<unknown> {\n  return await myHelperFunction\n}\n'],
    ['augmented assignment', 'augassign-ref.js', 'export function myHelperFunction() {}\nexport let cur = null\ncur ||= myHelperFunction\n'],
    ['comma expression', 'sequence-ref.js', 'export function myHelperFunction() {}\nexport const a = (0, myHelperFunction)\n'],
    ['object spread', 'objspread-ref.js', 'export const myHelperFunction = {}\nexport const a = { ...myHelperFunction }\n'],
    ['array spread', 'arrspread-ref.js', 'export const myHelperFunction = []\nexport const a = [...myHelperFunction]\n'],
    ['computed key', 'computedkey-ref.js', 'export const myHelperFunction = 1\nexport const a = { [myHelperFunction]: 1 }\n'],
    ['unary operand', 'unary-ref.js', 'export function myHelperFunction() {}\nexport const a = void myHelperFunction\n'],
    ['yielded value', 'yield-ref.js', 'export function myHelperFunction() {}\nexport function* driver() {\n  yield myHelperFunction\n}\n'],
  ])('captures a reference in a %s', async (_label, name, source) => {
    const file = write(name, source)
    const result = await parseFile(file)
    expect(result.refs.map((r) => r.name)).toContain('myHelperFunction')
  })

  it.each([
    ['decorator', 'decorator_ref.py', 'def my_helper_function(f):\n    return f\n@my_helper_function\ndef g():\n    pass\n'],
    ['dictionary value', 'dictvalue_ref.py', 'def my_helper_function():\n    pass\nCALLBACKS = {"key": my_helper_function}\n'],
    ['f-string interpolation', 'fstring_ref.py', 'def my_helper_function():\n    pass\ndef driver():\n    return f"{my_helper_function}"\n'],
    ['tuple element', 'tuple_ref.py', 'def my_helper_function():\n    pass\nHANDLERS = (my_helper_function,)\n'],
    ['set element', 'set_ref.py', 'def my_helper_function():\n    pass\nHANDLERS = {my_helper_function}\n'],
    ['augmented assignment', 'augassign_ref.py', 'def my_helper_function():\n    pass\ndef driver(acc):\n    acc += my_helper_function\n    return acc\n'],
    ['list comprehension body', 'listcomp_ref.py', 'def my_helper_function():\n    pass\ndef driver(values):\n    return [my_helper_function for _ in values]\n'],
    ['set comprehension body', 'setcomp_ref.py', 'def my_helper_function():\n    pass\ndef driver(values):\n    return {my_helper_function for _ in values}\n'],
    ['generator expression body', 'genexpr_ref.py', 'def my_helper_function():\n    pass\ndef driver(values):\n    return (my_helper_function for _ in values)\n'],
    ['dictionary comprehension value', 'dictcomp_ref.py', 'def my_helper_function():\n    pass\ndef driver(values):\n    return {k: my_helper_function for k in values}\n'],
    ['comprehension iterable', 'compiter_ref.py', 'my_helper_function = []\ndef driver():\n    return [x for x in my_helper_function]\n'],
    ['lambda body', 'lambda_ref.py', 'def my_helper_function():\n    pass\ndef driver():\n    return lambda: my_helper_function\n'],
    ['list splat', 'listsplat_ref.py', 'my_helper_function = []\ndef driver():\n    return [*my_helper_function]\n'],
    ['dictionary splat', 'dictsplat_ref.py', 'my_helper_function = {}\ndef driver():\n    return {**my_helper_function}\n'],
    ['awaited value', 'awaitpy_ref.py', 'def my_helper_function():\n    pass\nasync def driver():\n    return await my_helper_function\n'],
    ['yielded value', 'yieldpy_ref.py', 'def my_helper_function():\n    pass\ndef driver():\n    yield my_helper_function\n'],
    ['raised value', 'raise_ref.py', 'class my_helper_function(Exception):\n    pass\ndef driver():\n    raise my_helper_function\n'],
  ])('captures a Python reference in a %s', async (_label, name, source) => {
    const file = write(name, source)
    const result = await parseFile(file)
    expect(result.refs.map((r) => r.name)).toContain('my_helper_function')
  })

  // The exclusion is deliberate and load-bearing, so it is pinned rather than left to drift: were an export counted as a reference, every exported symbol would look used by its own export line and `dead` would stop reporting anything at all. This is the one case above where "no ref recorded" is the correct answer rather than the bug.
  it('does not count a symbol\'s own export as a reference to it', async () => {
    const file = write('export-not-a-ref.js', 'function myHelperFunction() {}\nexport default myHelperFunction\n')
    const result = await parseFile(file)
    expect(result.refs.map((r) => r.name)).not.toContain('myHelperFunction')
  })

  it('captures a Python function passed as a bare callback argument', async () => {
    const file = write(
      'callback_ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        'def driver(items):\n' +
        '    return list(map(my_helper_function, items))\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
  })

  it('captures a Python function assigned to a variable', async () => {
    const file = write(
      'assignment_ref.py',
      'def my_helper_function(x):\n' +
        '    return x + 1\n' +
        'def driver():\n' +
        '    x = my_helper_function\n' +
        '    return x\n',
    )
    const result = await parseFile(file)
    const ref = result.refs.find((r) => r.name === 'my_helper_function')
    expect(ref).toBeDefined()
    expect(ref?.context).toBe('driver')
  })

  it('does not record a false value-position ref for an identifier used in a nested expression', async () => {
    // Guard against over-matching: `a.b`, `a + b`, and a call result passed as an argument must never be captured as if the bare name itself were passed/assigned directly.
    const file = write(
      'no-overmatch.ts',
      'function notAValuePositionRef(): number { return 1 }\n' +
        'export function driver(): number {\n' +
        '  const sum = 1 + notAValuePositionRef().length\n' +
        '  return sum\n' +
        '}\n',
    )
    const result = await parseFile(file)
    // notAValuePositionRef IS captured as a call-site ref (it's invoked with parens), but must appear exactly once -- not double-counted by an over-broad value-position match on the same identifier inside the binary expression it's nested in.
    const refs = result.refs.filter((r) => r.name === 'notAValuePositionRef')
    expect(refs).toHaveLength(1)
  })

  it('yields no refs for a language without a tree-sitter grammar', async () => {
    const file = write('notes.md', '# Title\n\nsome prose calling foo()\n')
    const result = await parseFile(file)
    expect(result.refs).toEqual([])
  })

  it('indexes .mdx headings as markdown symbols instead of skipping the file as unknown', async () => {
    // Regression: .mdx had no EXTENSION_LANGUAGE entry, so parseFile/detectLanguage classified it as 'unknown' and cmdIndex skipped it entirely -- no headings ever made it into the symbol index for MDX docs.
    const file = write('guide.mdx', '# Title\n\n## Setup\n\nsome content\n')
    const result = await parseFile(file)
    expect(result.language).toBe('markdown')
    const names = result.symbols.map((s) => s.name)
    expect(names).toContain('Title')
    expect(names).toContain('Setup')
  })
})

describe('isTreeSitterAvailable', () => {
  it('returns true for every bundled-grammar language (regression-coverage gap: only typeof was ever checked for the bundled languages, so a regression returning false for all of them -- e.g. an inverted condition -- would still pass "is a boolean")', () => {
    expect(isTreeSitterAvailable('typescript')).toBe(true)
    expect(isTreeSitterAvailable('python')).toBe(true)
    expect(isTreeSitterAvailable('javascript')).toBe(true)
    // Provenance: HAND-DERIVED. TREE_SITTER_LANGUAGES is the registry's own list of tree-sitter languages and every grammar package it names is a dependency installed here, so each entry must load; the three literals above cannot see a branch dropped from loadGrammar for any other language.
    for (const lang of TREE_SITTER_LANGUAGES) expect(isTreeSitterAvailable(lang), lang).toBe(true)
    // A language with no bundled grammar is always false.
    expect(isTreeSitterAvailable('markdown')).toBe(false)
    expect(isTreeSitterAvailable('unknown')).toBe(false)
  })
})

describe('stripPythonStringQuotes', () => {
  it('handles empty triple-quoted strings (regression: off-by-one bug)', () => {
    expect(stripPythonStringQuotes('""""""')).toBe('')
    expect(stripPythonStringQuotes("''''''" )).toBe('')
  })
  it('strips triple-quoted strings correctly', () => {
    expect(stripPythonStringQuotes('"""hello"""')).toBe('hello')
    expect(stripPythonStringQuotes("'''world'''")).toBe('world')
  })
  it('strips single-quoted strings correctly', () => {
    expect(stripPythonStringQuotes('"hello"')).toBe('hello')
    expect(stripPythonStringQuotes("'world'")).toBe('world')
  })
  it('handles string prefixes (r, b, f, u)', () => {
    expect(stripPythonStringQuotes('r"raw string"')).toBe('raw string')
    expect(stripPythonStringQuotes('f"formatted"')).toBe('formatted')
  })
})

describe('isUnderSkipDir', () => {
  it('matches a path segment that is a containing directory, not the file itself (mutation-testing gap: the last segment -- the filename -- must be excluded from the skip-dir check, or a file whose own basename happens to equal a skip_dirs entry gets wrongly treated as living under a skipped directory)', () => {
    expect(isUnderSkipDir('/repo/node_modules/pkg/index.js', ['node_modules'])).toBe(true)
    // The file itself is literally named "dist" (no extension) -- this must NOT match, since skip_dirs describes containing directories, not filenames.
    expect(isUnderSkipDir('/repo/src/dist', ['dist'])).toBe(false)
    expect(isUnderSkipDir('/repo/src/dist/bundle.js', ['dist'])).toBe(true)
  })
})

describe('isParseSkipEligible', () => {
  const cfg = {
    skip_dirs: [],
    skip_files: ['coverage.json', 'coverage-final.json'],
    large_file_skip_kb: 1,
    large_file_symbol_only_kb: 1048576,
    embeddings_enabled: true,
    cross_project_symbols: true,
    max_chunks_per_file: 600,
    max_db_size_mb: 1500,
    auto_reclaim_embeddings: false,
    skip_minified: true,
  }

  it('does not skip a file whose size sits exactly at the cap (mutation-testing gap: the boundary check must be strictly greater-than, not greater-than-or-equal)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parser-test-'))
    const file = path.join(tmpDir, 'exact.txt')
    try {
      // Provenance: HAND-DERIVED. large_file_skip_kb is 1 in this cfg, so the cap is 1 * 1024 = 1024 bytes: one under and exactly at it stay, one over goes.
      for (const [size, skipped] of [[1023, false], [1024, false], [1025, true]] as const) {
        fs.writeFileSync(file, Buffer.alloc(size, 'a'))
        expect(isParseSkipEligible(file, cfg), `${size} bytes`).toBe(skipped)
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('skips known generated coverage-report basenames regardless of size or skip_dirs (coverage.json/coverage-final.json land at arbitrary depth, not just under a coverage/ dir)', () => {
    expect(isParseSkipEligible('/repo/coverage.json', cfg)).toBe(true)
    expect(isParseSkipEligible('/repo/sub/coverage-final.json', cfg)).toBe(true)
    expect(isParseSkipEligible('/repo/src/coverage.ts', cfg)).toBe(false)
  })

  it('honors indexing.skip_files as configurable, not hardcoded: an empty list re-includes coverage.json (opt-out), and a custom basename excludes a file the default list never covered (opt-in)', () => {
    const optedOut = {skip_dirs: [], skip_files: [], large_file_skip_kb: 1, large_file_symbol_only_kb: 1048576, embeddings_enabled: true, cross_project_symbols: true, max_chunks_per_file: 600, max_db_size_mb: 1500, auto_reclaim_embeddings: false, skip_minified: true}
    expect(isParseSkipEligible('/repo/coverage.json', optedOut)).toBe(false)

    const optedIn = {skip_dirs: [], skip_files: ['lcov.json'], large_file_skip_kb: 1, large_file_symbol_only_kb: 1048576, embeddings_enabled: true, cross_project_symbols: true, max_chunks_per_file: 600, max_db_size_mb: 1500, auto_reclaim_embeddings: false, skip_minified: true}
    expect(isParseSkipEligible('/repo/lcov.json', optedIn)).toBe(true)
    expect(isParseSkipEligible('/repo/coverage.json', optedIn)).toBe(false)
  })
})

describe("a stored body says the same thing as the span it is stored with", () => {
  // `read "file::symbol"` prints a header derived from the span and text taken from the body. If those two disagree the command serves text the file does not contain at the lines it claims. Measured on a real index before the fix: 4,394 of 11,391 symbols dropped real source from the span's first line -- 1,811 of them losing `export`, so a reader was told an exported symbol was module-private.
  const cases: Array<[string, string, string, string]> = [
    ['exported const', 'a.ts', 'export const alpha = 1\n', 'alpha'],
    ['plain const', 'b.ts', 'const beta = 2\n', 'beta'],
    ['let', 'c.ts', 'let gamma = 3\n', 'gamma'],
    ['exported type alias', 'd.ts', 'export type Delta = string | number\n', 'Delta'],
    ['exported arrow function', 'e.ts', 'export const eps = (n: number) => n + 1\n', 'eps'],
    ['javascript exported const', 'f.js', 'export const zeta = 4\n', 'zeta'],
    ['ambient declare', 'i.ts', 'declare const iota: string\n', 'iota'],
    ['exported ambient declare', 'j.ts', 'export declare const kappa: number\n', 'kappa'],
  ]

  for (const [label, name, source, symbolName] of cases) {
    it('keeps the whole first line of the span in the body: ' + label, async () => {
      const file = write(name, source)
      const syms = (await parseFile(file)).symbols
      const sym = syms.find((x) => x.name === symbolName)
      expect(sym, 'symbol ' + symbolName + ' was not extracted at all').toBeDefined()
      const fileLines = source.split(/\r?\n/)
      const span = fileLines.slice((sym?.lineStart ?? 1) - 1, sym?.lineEnd ?? 1).join('\n')
      expect(sym?.body).toBe(span)
      // The point of the span agreeing: the declaration keyword survives.
      expect(sym?.body.split('\n')[0]).toBe(fileLines[(sym?.lineStart ?? 1) - 1])
    })
  }

  // Non-discriminating on its own: a decorated_definition node already starts at the decorator, so this case passed before the fix too. It is kept as an invariant guard -- it fails if a future change narrows the span or widens the node out of step.
  it('keeps a python decorator inside the body it spans', async () => {
    const source = '@decorator\ndef handler():\n    return 1\n'
    const file = write('g.py', source)
    const syms = (await parseFile(file)).symbols
    const sym = syms.find((x) => x.name === 'handler')
    expect(sym).toBeDefined()
    const fileLines = source.split(/\r?\n/)
    expect(sym?.body).toBe(fileLines.slice((sym?.lineStart ?? 1) - 1, sym?.lineEnd ?? 1).join('\n'))
    expect(sym?.body).toContain('@decorator')
  })
  it('does not give every declarator the whole declaration when one line holds many', async () => {
    // The widening is deliberately skipped here. A minified bundle puts hundreds of declarators on one line, and handing each of them the whole declaration is the quadratic storage blow-up tests/index_amplification_guard.test.ts exists to catch.
    const source = 'const one = 1, two = 2, three = 3\n'
    const file = write('h.ts', source)
    const syms = (await parseFile(file)).symbols
    for (const name of ['one', 'two', 'three']) {
      const sym = syms.find((x) => x.name === name)
      expect(sym, name + ' was not extracted').toBeDefined()
      expect(sym?.body).not.toContain('const ')
      expect(sym?.body.length).toBeLessThan(source.length)
    }
  })
  it('keeps `export` on a decorated class, and invents no newline for a same-line decorator', async () => {
    const multi = write('k.ts', '@dec\nexport class Deco {}\n')
    const a = (await parseFile(multi)).symbols.find((x) => x.name === 'Deco')
    expect(a?.body).toBe('@dec\nexport class Deco {}')
    expect(a?.lineStart).toBe(1)
    expect(a?.lineEnd).toBe(2)

    // Glueing the decorator and the node together used to put a newline here that the file does not contain, and lose the `export` sitting between them.
    const same = write('l.ts', '@dec export class Same {}\n')
    const b = (await parseFile(same)).symbols.find((x) => x.name === 'Same')
    expect(b?.body).toBe('@dec export class Same {}')
    expect(b?.lineStart).toBe(1)
    expect(b?.lineEnd).toBe(1)
  })

  it('keeps `export default` when it sits on its own line above the declaration', async () => {
    const file = write('m.ts', '// doc\nexport default\nfunction later() {}\n')
    const sym = (await parseFile(file)).symbols.find((x) => x.name === 'later')
    expect(sym?.body).toBe('export default\nfunction later() {}')
    expect(sym?.lineStart).toBe(2)
    expect(sym?.lineEnd).toBe(3)
  })

  // HAND-DERIVED: each source is one statement, so the expected span is its own lines counted by hand.
  it('indexes a nameless `export default` function, generator, arrow or class as `default`', async () => {
    const cases: Array<[string, string, string]> = [
      ['d1.ts', 'export default function () {\n  return 1\n}\n', 'function'],
      ['d2.js', 'export default async function () {\n  return 1\n}\n', 'function'],
      ['d3.ts', 'export default function* () {\n  yield 1\n}\n', 'function'],
      ['d4.ts', 'export default () => {\n  return 1\n}\n', 'function'],
      ['d5.js', 'export default class {\n  run() {}\n}\n', 'class'],
    ]
    for (const [name, source, kind] of cases) {
      const syms = (await parseFile(write(name, source))).symbols
      const sym = syms.find((x) => x.name === 'default')
      expect(sym, name).toMatchObject({ kind, lineStart: 1, lineEnd: 3, body: source.trimEnd() })
    }
    // The class's own method is still indexed, and the arrow's body opens a scope like any function's.
    expect((await parseFile(write('d6.ts', 'export default class {\n  run() {}\n}\n'))).symbols.map((s) => s.name).sort()).toEqual(['default', 'run'])
    expect((await parseFile(write('d7.ts', 'export default () => {\n  const inner = 1\n  return inner\n}\n'))).symbols.map((s) => s.name)).toEqual(['default'])
  })

  it('leaves a named default export under its own name and indexes nothing for a re-exported value', async () => {
    const named = (await parseFile(write('e1.ts', 'export default function named() {}\nexport class Other {}\n'))).symbols
    expect(named.map((s) => s.name).sort()).toEqual(['Other', 'named'])
    const value = (await parseFile(write('e2.ts', 'const v = 1\nexport default v\n'))).symbols
    expect(value.map((s) => s.name)).toEqual(['v'])
  })

  it('indexes a nameless `export default` object or call as a `default` variable, through a satisfies or as wrapper too', async () => {
    // HAND-DERIVED: written from the ES module and TypeScript grammars; line numbers counted by hand.
    const cases: Array<[string, string]> = [
      ['f1.ts', 'export default {\n  a: 1,\n}\n'],
      ['f2.js', 'export default defineConfig({\n  base: "/",\n})\n'],
      ['f3.ts', 'export default {\n  a: 1,\n} satisfies Config\n'],
      ['f4.ts', 'export default {\n  a: 1,\n} as Config\n'],
      ['f5.ts', 'export default Vue.extend({\n  a: 1,\n})\n'],
    ]
    for (const [name, source] of cases) {
      const sym = (await parseFile(write(name, source))).symbols.find((x) => x.name === 'default')
      expect(sym, name).toMatchObject({ kind: 'variable', lineStart: 1, lineEnd: 3, body: source.trimEnd() })
    }
    // A bare name, a member, a literal or a wrapped bare name is something defined elsewhere or nothing at all, so no `default` is made up for it.
    const none: Array<[string, string]> = [
      ['g1.ts', 'const v = 1\nexport default v\n'],
      ['g2.ts', 'import * as ns from "./ns"\nexport default ns.value\n'],
      ['g3.ts', 'export default 42\n'],
      ['g4.ts', 'const v = 1\nexport default v satisfies number\n'],
    ]
    for (const [name, source] of none) expect((await parseFile(write(name, source))).symbols.some((s) => s.name === 'default'), name).toBe(false)
  })

  it('keeps go declaration keywords, but not for a grouped declaration', async () => {
    const file = write('n.go', 'package main\n\nvar gx = 1\n\nconst gy = 2\n\ntype GT struct{}\n')
    const syms = (await parseFile(file)).symbols
    expect(syms.find((x) => x.name === 'gx')?.body).toBe('var gx = 1')
    expect(syms.find((x) => x.name === 'gy')?.body).toBe('const gy = 2')
    expect(syms.find((x) => x.name === 'GT')?.body).toBe('type GT struct{}')

    // A grouped `var ( ... )` holds several specs, so widening each of them to the whole group is the same fan-out the multi-declarator case avoids.
    const grouped = write('o.go', 'package main\n\nvar (\n\tp = 1\n\tq = 2\n)\n')
    const g = (await parseFile(grouped)).symbols
    expect(g.find((x) => x.name === 'p')?.body).toBe('p = 1')
    expect(g.find((x) => x.name === 'q')?.body).toBe('q = 2')
  })
})
