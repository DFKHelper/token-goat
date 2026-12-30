/** Regression: a wrapped parameter or expression line read as a member of its own (a Dart `void Function(int) cb,` parameter, a C# expression after an arrow, a C# lambda argument on its own line), which filed a false symbol and cut the real member above it short; and Dart block comments nest, so text after an inner `*\/` is still comment. Provenance: HAND-DERIVED, each fixture is written from the Dart language specification (function types, nested block comments) and the C# language specification (expression-bodied members, lambda expressions); the expected member names are computed from the source text by hand. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { parseFile } from '../src/parser.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-wrapped-member-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function symbolsOf(name: string, lines: string[]) {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return (await parseFile(file)).symbols
}

const names = (syms: readonly { name: string; kind: string }[], kinds: readonly string[]): string[] =>
  syms.filter((s) => kinds.includes(s.kind)).map((s) => s.name)

describe('Dart: a wrapped parameter is not a member', () => {
  it('a function-typed parameter on its own line is no function, and the method keeps its whole body', async () => {
    const syms = await symbolsOf('a.dart', [
      'class A {', // 1
      '  void run(', // 2
      '    void Function(int) callback,', // 3
      '    int n,', // 4
      '  ) {', // 5
      '    callback(n);', // 6
      '  }', // 7
      '', // 8
      '  void other() {}', // 9
      '}', // 10
    ])
    expect(names(syms, ['function'])).toEqual(['run', 'other'])
    const run = syms.find((s) => s.name === 'run')
    expect(run?.lineEnd).toBe(7)
  })

  it('a function-typed parameter of a top-level function is no function', async () => {
    const syms = await symbolsOf('b.dart', [
      'void top(', // 1
      '  String Function(int) cb,', // 2
      ') {', // 3
      '  cb(1);', // 4
      '}', // 5
      'void next() {}', // 6
    ])
    expect(names(syms, ['function'])).toEqual(['top', 'next'])
    expect(syms.find((s) => s.name === 'top')?.lineEnd).toBe(5)
  })

  it('a method after an annotation and one after a comment ending in a comma stay', async () => {
    const syms = await symbolsOf('c.dart', [
      'class B {', // 1
      '  @override', // 2
      "  String build() => 'x';", // 3
      '  // one, two,', // 4
      '  int count() => 1;', // 5
      '  @Deprecated(', // 6
      "    'use count',", // 7
      '  )', // 8
      '  int total() => 2;', // 9
      '}', // 10
    ])
    expect(names(syms, ['function'])).toEqual(['build', 'count', 'total'])
  })
})

describe('Dart: block comments nest', () => {
  it('text after an inner closer is still comment', async () => {
    const syms = await symbolsOf('d.dart', [
      '/* outer', // 1
      '   /* inner */', // 2
      'void hidden() {}', // 3
      '*/', // 4
      'void shown() {}', // 5
    ])
    expect(names(syms, ['function'])).toEqual(['shown'])
  })

  it('a brace after an inner closer does not pop the open class', async () => {
    const syms = await symbolsOf('e.dart', [
      'class K {', // 1
      '  /* a /* b */ }', // 2
      '  */', // 3
      '  void kept() {}', // 4
      '}', // 5
      'void after() {}', // 6
    ])
    expect(syms.find((s) => s.name === 'kept')?.parent).toBe('K')
    expect(names(syms, ['function'])).toEqual(['kept', 'after'])
  })
})

describe('C#: a wrapped expression is not a member', () => {
  it('an expression on the line after an arrow is no method or property', async () => {
    const syms = await symbolsOf('a.cs', [
      'public class Orders', // 1
      '{', // 2
      '    public string Title(bool ready) =>', // 3
      '        ready ? FormatReady(1) : FormatDraft(2);', // 4
      '', // 5
      '    private string FormatReady(int a)', // 6
      '    {', // 7
      '        return a.ToString();', // 8
      '    }', // 9
      '}', // 10
    ])
    expect(names(syms, ['method', 'var'])).toEqual(['Title', 'FormatReady'])
    expect(syms.find((s) => s.name === 'Title')?.lineEnd).toBe(4)
  })

  it('a lambda argument on its own line is no property', async () => {
    const syms = await symbolsOf('b.cs', [
      'public class Q', // 1
      '{', // 2
      '    public Task Run() => Execute(', // 3
      '        async ctx => await Do(ctx),', // 4
      '        null);', // 5
      '', // 6
      '    private static readonly Func<int, int> Twice =', // 7
      '        static y => y + y;', // 8
      '', // 9
      '    public Task Execute(Func<int, Task> f, object o)', // 10
      '    {', // 11
      '        return f(1);', // 12
      '    }', // 13
      '}', // 14
    ])
    expect(names(syms, ['method', 'var'])).toEqual(['Run', 'Execute'])
    expect(syms.find((s) => s.name === 'Run')?.lineEnd).toBe(5)
  })

  it('a method after an attribute line, an enum and a property that ends in a brace stays', async () => {
    const syms = await symbolsOf('c.cs', [
      'public class P', // 1
      '{', // 2
      '    public enum Mode { A, B }', // 3
      '    [Obsolete("x,")]', // 4
      '    public void First() { }', // 5
      '    public int Size { get; set; }', // 6
      '    // wrapped, with a comma,', // 7
      '    public void Second() { }', // 8
      '    [Flags,', // 9
      '     Other]', // 10
      '    public void Third() { }', // 11
      '    public string Label', // 12
      '    {', // 13
      '        get { return "a"; }', // 14
      '    }', // 15
      '    public void Fourth() { }', // 16
      '}', // 17
    ])
    expect(names(syms, ['method', 'var'])).toEqual(['First', 'Size', 'Second', 'Third', 'Label', 'Fourth'])
  })

  it('a member after a base-type list and a label-shaped line stays', async () => {
    const syms = await symbolsOf('d.cs', [
      'public class Base :', // 1
      '    IDisposable,', // 2
      '    IComparable', // 3
      '{', // 4
      '    public void Dispose() { }', // 5
      '}', // 6
      'public class Next', // 7
      '{', // 8
      '    default:', // 9
      '    public void After() { }', // 10
      '}', // 11
    ])
    expect(names(syms, ['method'])).toEqual(['Dispose', 'After'])
  })
})
