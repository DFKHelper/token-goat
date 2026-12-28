/** Regression: a C or C++ file whose tree has an error lost or misnamed the symbols after the construct the grammar could not read (a conditional method head, a macro field line in a struct, an export word between `class` and its name, a calling-convention word before a function name, a kernel `__init` word). A function that is in the file but not in the index makes the model believe it does not exist. Provenance: every source text below is CAPTURE-shaped: it is cut down from the samples the P52 probe measured with the installed CLI (n7.cpp, q1.c, h8.h, m3.c, m3x.cpp of S/p52_probe, report_401_P52.md bugs 1, 4 and 5), and the expected names are HAND-DERIVED from reading each text. The tree facts the fix relies on (a `qualified_identifier` whose `::` is MISSING keeps the space inside its text, a `class A_EXPORT One : public Base {` parses as a class named `A_EXPORT` followed by an ERROR) are CAPTURE: a dump of these exact texts with tree-sitter-cpp and tree-sitter-c from node_modules. */
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile, setTreeSitterCoreForTesting } from '../src/parser.js'
import type { TsParser, TsParserCtor } from '../src/parser.js'

let parseCalls = 0
const RealParser = createRequire(import.meta.url)('tree-sitter') as TsParserCtor

class CountingParser implements TsParser {
  private readonly delegate: TsParser = new RealParser()

  setLanguage(language: unknown): void {
    this.delegate.setLanguage(language)
  }

  parse(input: string) {
    parseCalls++
    return this.delegate.parse(input)
  }
}

let TMP: string

beforeAll(() => setTreeSitterCoreForTesting(CountingParser))
afterAll(() => setTreeSitterCoreForTesting(undefined))
beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-c-macros-'))
  parseCalls = 0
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

async function parseRefs(name: string, source: string) {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, source)
  return (await parseFile(file)).refs
}

const lines = (...l: string[]): string => l.join('\n') + '\n'

describe('C and C++ files past a construct the grammar cannot read', () => {
  it('indexes the class, its method and the out-of-class methods after a method head written twice under a condition', async () => {
    const source = lines(
      'class Widget {', // 1
      ' public:', // 2
      '#ifdef WIDE', // 3
      '  void draw(int w, int h) {', // 4
      '#else', // 5
      '  void draw(int w) {', // 6
      '#endif', // 7
      '    paint();', // 8
      '  }', // 9
      '  int size() const { return n; }', // 10
      ' private:', // 11
      '  int n;', // 12
      '};', // 13
      '',
      'bool Value::IsUndefined() const {', // 15
      '  return true;', // 16
      '}', // 17
      '',
      'void Widget::paint() {', // 19
      '  run();', // 20
      '}', // 21
      '',
      'int plain_after(int a) {', // 23
      '  return a;', // 24
      '}', // 25
    )
    const symbols = await parse('n7.cpp', source)
    expect(symbols.filter((s) => s.kind === 'class').map((s) => `${s.name}@${s.lineStart}`)).toEqual(['Widget@1'])
    const fns = symbols.filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart} parent=${s.parent}`)
    expect(fns).toEqual(expect.arrayContaining(['draw@4 parent=Widget', 'size@10 parent=Widget', 'IsUndefined@15 parent=Value', 'paint@19 parent=Widget', 'plain_after@23 parent=']))
    expect(fns.filter((f) => f.startsWith('Value@') || f.startsWith('Widget@'))).toEqual([])
    // The body is the file's own text, conditional lines included, never the blanked copy.
    const draw = symbols.find((s) => s.name === 'draw' && s.lineStart === 4)
    expect(draw?.body).toBe(source.split('\n').slice(3, 9).join('\n').trimStart())
  })

  it('finds every function after a struct whose body is one field macro', async () => {
    const source = lines(
      'int before_a(int x);', // 1
      '',
      'struct uv_req_s {', // 3
      '  UV_REQ_FIELDS', // 4
      '};', // 5
      '',
      'int after_one(int x);', // 7
      '',
      'struct uv_shutdown_s {', // 9
      '  UV_REQ_FIELDS', // 10
      '  uv_stream_t* handle;', // 11
      '};', // 12
      '',
      'int after_two(int x);', // 14
      'void after_three(int x);', // 15
      'size_t after_four(int x);', // 16
      '',
      'int after_five(int x)', // 18
      '{', // 19
      '  return x;', // 20
      '}', // 21
      '',
      'struct plain_s { int a; };', // 23
      '',
      'int last_decl(int x);', // 25
    )
    for (const name of ['q1.c', 'q1.h']) {
      const names = (await parse(name, source)).filter((s) => s.kind === 'function').map((s) => s.name)
      expect(names, name).toEqual(['before_a', 'after_one', 'after_two', 'after_three', 'after_four', 'after_five', 'last_decl'])
    }
  })

  it('names a class with an export word by its own name and keeps the bases out of the function rows', async () => {
    const source = lines(
      '#pragma once',
      'class A_EXPORT One : public Base {', // 2
      ' public:',
      '  int a() { return 1; }', // 4
      '};',
      '',
      'class A_EXPORT Two : public Base {', // 7
      '  int b;',
      '};',
      '',
      'class A_EXPORT Three : public ns::Base<int> {', // 11
      ' public:',
      '  void c();', // 13
      '};',
      '',
      'class A_EXPORT Four final : public Base {', // 16
      ' public:',
      '  void d();', // 18
      '};',
      '',
      'class A_EXPORT Five : public Base, public Other {', // 21
      ' public:',
      '  void e();', // 23
      '};',
      '',
      'class A_EXPORT Six;',
      '',
      'struct A_EXPORT Seven : Base {', // 28
      '  int g;',
      '};',
      '',
      'class Eight : public Base {', // 32
      '  int h;',
      '};',
    )
    const symbols = await parse('h8.h', source)
    const types = symbols.filter((s) => s.kind === 'class' || s.kind === 'struct').map((s) => `${s.name}@${s.lineStart}`)
    expect(types).toEqual(['One@2', 'Two@7', 'Three@11', 'Four@16', 'Five@21', 'Seven@28', 'Eight@32'])
    const fns = symbols.filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart} parent=${s.parent}`)
    // The methods c, d and e are only declared in their classes; they are rows since declared methods are stored, and the bases `Base`, `ns::Base<int>` and `Other` are still no rows.
    expect(fns).toEqual(['a@4 parent=One', 'c@13 parent=Three', 'd@18 parent=Four', 'e@23 parent=Five'])
  })

  it('stores a function after a calling-convention word under its own name only', async () => {
    const source = lines(
      'int WINAPI WinMain(HINSTANCE a, HINSTANCE b, LPSTR c, int d)', // 1
      '{',
      '\treturn 0;',
      '}',
      '',
      'void CALLBACK TimerProc(HWND h, UINT m, UINT_PTR id, DWORD t)', // 6
      '{',
      '\treturn;',
      '}',
      '',
      'int APIENTRY wWinMain(HINSTANCE a, HINSTANCE b, LPWSTR c, int d)', // 11
      '{',
      '\treturn 0;',
      '}',
      '',
      'int main(void)', // 16
      '{',
      '\treturn 0;',
      '}',
    )
    for (const name of ['m3x.cpp', 'm3.c']) {
      const fns = (await parse(name, source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}`)
      expect(fns, name).toEqual(['WinMain@1', 'TimerProc@6', 'wWinMain@11', 'main@16'])
    }
  })

  it('stores a kernel function with an extra word before its name', async () => {
    const source = lines(
      'static int __init foo_init(void)', // 1
      '{',
      '\treturn 0;',
      '}',
      '',
      'static int __maybe_unused helper_a(struct device *dev)', // 6
      '{',
      '\treturn 0;',
      '}',
      '',
      'int after(int x);', // 11
    )
    for (const name of ['m3.c', 'm3x.cpp']) {
      const fns = (await parse(name, source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}`)
      expect(fns, name).toEqual(['foo_init@1', 'helper_a@6', 'after@11'])
    }
  })

  it('keeps lines, names and bodies of the original text when comments hold non-Latin and astral characters', async () => {
    const source = lines(
      '/* \u4e2d\u6587\u6ce8\u91ca \u{1F600} */ // \u0434\u0430', // 1
      'struct S {', // 2
      '  UV_FIELDS', // 3
      '};', // 4
      '#ifdef X', // 5
      'int f1(int a) { return a; } // \u{1F600}\u4e2d', // 6
      '#else', // 7
      'int f2(int a) { return a; }', // 8
      '#endif', // 9
      'int WINAPI g1(int a) { return a; } /* \u00e9\u00e9 */ int h1(int a) { return a; }', // 10
    )
    const symbols = await parse('uni.c', source)
    const fns = symbols.filter((s) => s.kind === 'function')
    expect(fns.map((s) => `${s.name}@${s.lineStart}`)).toEqual(expect.arrayContaining(['f1@6', 'g1@10', 'h1@10']))
    const all = source.split('\n')
    for (const f of fns.filter((s) => s.name !== 'f2')) expect(all[f.lineStart - 1], f.name).toContain(f.body.split('\n')[0] ?? '')
    expect(fns.find((s) => s.name === 'g1')?.body).toBe('int WINAPI g1(int a) { return a; }')
    expect(fns.find((s) => s.name === 'h1')?.body).toBe('int h1(int a) { return a; }')
  })

  it('keeps a function that only an unreadable-free else branch holds', async () => {
    const source = lines(
      '#if A', // 1
      'int one(int a);', // 2
      '#else', // 3
      'int two(int a);', // 4
      '#endif', // 5
      'struct s { UV_FIELDS', // 6
      '};', // 7
      'int three(int a);', // 8
    )
    const fns = (await parse('else.c', source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}`)
    expect(fns).toEqual(['one@2', 'two@4', 'three@8'])
  })

  it('keeps the calls made in a blanked else branch, each once and in line order', async () => {
    // HAND-DERIVED: the struct with a bare macro line makes the first tree faulty, so the blanked text wins; beta is called only in the else branch (line 4).
    const source = lines(
      '#if A', // 1
      'int one(int a) { return alpha(a); }', // 2
      '#else', // 3
      'int two(int a) { return beta(a); }', // 4
      '#endif', // 5
      'struct s {', // 6
      '  UV_FIELDS', // 7
      '};', // 8
      'int three(int a) { return gamma(a); }', // 9
    )
    for (const name of ['elsecall.c', 'elsecall.cpp']) {
      const refs = (await parseRefs(name, source)).filter((r) => ['alpha', 'beta', 'gamma'].includes(r.name))
      expect(refs.map((r) => `${r.name}@${r.line}/${r.context}`), name).toEqual(['alpha@2/one', 'beta@4/two', 'gamma@9/three'])
      const orig = source.split('\n')
      for (const r of refs) expect(orig[r.line - 1]?.slice(r.col, r.col + r.name.length), name).toBe(r.name)
    }
  })

  it('does not blank a legitimate return type or a capital-letter word that is not a macro line', async () => {
    const source = lines(
      'struct pt {', // 1
      '  int x;', // 2
      '};', // 3
      'UV_EXTERN int uv_close(int h);', // 4
      'HANDLE CreateThing(int a);', // 5
      'WINBASEAPI HANDLE WINAPI OpenIt(int a);', // 6
      'struct CFG cfg = { 1 };', // 7
      'struct pt3 {', // 8
      '  UV_FIELDS', // 9
      '};', // 10
      'DWORD LastOne(void);', // 11
    )
    const fns = (await parse('keep.c', source)).filter((s) => s.kind === 'function').map((s) => `${s.name}@${s.lineStart}`)
    expect(fns).toEqual(['uv_close@4', 'CreateThing@5', 'OpenIt@6', 'LastOne@11'])
  })

  it('keeps the full name of an operator and a destructor', async () => {
    const source = lines(
      'class W {', // 1
      ' public:', // 2
      '#ifdef A', // 3
      '  void f(int a) {', // 4
      '#else', // 5
      '  void f() {', // 6
      '#endif', // 7
      '  }', // 8
      '  bool operator==(const W& o) const { return true; }', // 9
      '  ~W() {}', // 10
      '  operator bool() const { return true; }', // 11
      '};', // 12
      'bool W::operator!=(const W& o) const { return false; }', // 13
    )
    const fns = (await parse('ops.cpp', source)).filter((s) => s.kind === 'function').map((s) => s.name)
    expect(fns).toEqual(expect.arrayContaining(['f', 'operator==', '~W', 'operator!=']))
  })

  it('names a function by its last word when a macro sits between the return type and the name', async () => {
    // HAND-DERIVED: PASCAL_CALL and FAST_PATH are not export or calling-convention words, so the blanking leaves them and the reader folds them into the name.
    const source = lines(
      'int PASCAL_CALL WinMain(int a) { return a; }', // 1
      'static void FAST_PATH helper(int a) { }', // 2
      'int plain(int a) { return a; }', // 3
    )
    for (const name of ['mac.c', 'mac.cpp']) {
      const names = (await parse(name, source)).filter((s) => s.kind === 'function').map((s) => s.name)
      expect(names, name).toEqual(['WinMain', 'helper', 'plain'])
    }
    const members = (await parse('proto.cpp', lines('class K {', '  bool operator<(const K& o) const { return true; }', '};', 'int MY_CALL K::run(int a) { return a; }'))).map((s) => s.name)
    expect(members).toEqual(expect.arrayContaining(['operator<', 'run']))
    expect(members.filter((n) => n.includes(' '))).toEqual([])
  })

  it('parses a file without an error once and a broken one at most twice, a header at most three times', async () => {
    await parse('clean.c', 'int a(int x);\nint b(int x) { return x; }\n')
    expect(parseCalls).toBe(1)
    parseCalls = 0
    await parse('broken.c', 'struct s {\n  UV_FIELDS\n};\nint a(int x);\n')
    expect(parseCalls).toBe(2)
    parseCalls = 0
    await parse('clean_class.h', 'class A {\n int f(int x);\n};\n')
    expect(parseCalls).toBe(1)
    parseCalls = 0
    await parse('broken_class.h', 'class A {\n#ifdef X\n  void f() {\n#else\n  void f(int) {\n#endif\n }\n};\nstruct s {\n  UV_FIELDS\n};\nint z(int x);\n')
    expect(parseCalls).toBeLessThanOrEqual(3)
    expect(parseCalls).toBeGreaterThan(1)
  })

  it('reads a long file with many conditionals, macro lines and keywords in time linear in its size', async () => {
    // A quadratic blanker or a pattern that runs back over the text would not finish here; the assertion is on the rows, never on a clock.
    const block = lines('#if A', 'int f(int a);', '#else', 'int g(int a);', '#endif', 'struct S_EXPORT s {', '  X_FIELDS', '  int a;', '};')
    const source = block.repeat(1000) + 'class '.repeat(20000) + '\n' + 'int last_fn(int a);\n'
    const symbols = await parse('long.h', source)
    expect(symbols.some((s) => s.name === 'last_fn')).toBe(true)
    expect(symbols.filter((s) => s.name === 'f').length).toBe(1000)
  })
})
