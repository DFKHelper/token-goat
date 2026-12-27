import { describe, expect, it } from 'vitest'

import { parseFixture } from './helpers/parse-fixture.js'

// `name:parent:lineStart-lineEnd` of every symbol, through the real parseFile path.
async function rows(fileName: string, content: string): Promise<string[]> {
  const { symbols } = await parseFixture(fileName, content)
  return symbols.map((s) => `${s.name}:${s.parent}:${s.lineStart}-${s.lineEnd}`)
}

async function names(fileName: string, content: string): Promise<string[]> {
  const { symbols } = await parseFixture(fileName, content)
  return symbols.map((s) => s.name)
}

describe('C#: a wrapped expression line is not a method declaration', () => {
  // HAND-DERIVED: lines counted by hand from the text below (the line numbers in the comments are 1-based).
  const src = [
    'namespace N', // 1
    '{', // 2
    '    public class Parser', // 3
    '    {', // 4
    '        private static readonly Regex Token =', // 5
    '            new Regex("x");', // 6
    '', // 7
    '        public static Bar Create(int a) =>', // 8
    '            new Bar(a);', // 9
    '', // 10
    '        public IEnumerable<int> All() =>', // 11
    '            from x in Source(1)', // 12
    '            select Convert(x);', // 13
    '', // 14
    '        public int After(int a)', // 15
    '        {', // 16
    '            return a;', // 17
    '        }', // 18
    '    }', // 19
    '}', // 20
    '',
  ].join('\n')

  it('keeps the real method above the expression and finds the one after it', async () => {
    const got = await rows('Parser.cs', src)
    expect(got).toContain('Create:Parser:8-9')
    expect(got).toContain('All:Parser:11-13')
    expect(got).toContain('After:Parser:15-18')
    expect(got).toContain('Parser::3-19')
  })

  it('lists no phantom method for the expression text', async () => {
    const got = await names('Parser.cs', src)
    for (const phantom of ['Regex', 'Bar', 'Source', 'Convert']) expect(got.filter((n) => n === phantom)).toEqual([])
  })

  // HAND-DERIVED: every one of these is a declaration and must still be listed.
  it('still lists a constructor, a generic method, a type named like a keyword prefix and a new modifier', async () => {
    const decl = [
      'public class Box', // 1
      '{', // 2
      '    public Box(int a) { }', // 3
      '    public T Get<T>(int i) { return default; }', // 4
      '    public newItem Make(int a) { return null; }', // 5
      '    public new void Dispose() { }', // 6
      '    public selectable Pick(int a) { return null; }', // 7
      '}', // 8
      '',
    ].join('\n')
    const got = await rows('Box.cs', decl)
    expect(got).toContain('Box::1-8')
    expect(got).toContain('Get:Box:4-4')
    expect(got).toContain('Make:Box:5-5')
    expect(got).toContain('Dispose:Box:6-6')
    expect(got).toContain('Pick:Box:7-7')
  })

  // HAND-DERIVED: 300 members, each two lines (an arrow header and its wrapped expression). The count of symbols, not the time, bounds the work.
  it('300 repeated wrapped expressions yield exactly 300 methods, each with its own span', async () => {
    const lines = ['public class Many', '{']
    for (let i = 0; i < 300; i++) lines.push(`    public Regex m${i}() =>`, '        new Regex("x");')
    lines.push('}', '')
    const { symbols } = await parseFixture('Many.cs', lines.join('\n'))
    const methods = symbols.filter((s) => s.parent === 'Many')
    expect(methods.length).toBe(300)
    expect(symbols.filter((s) => s.name === 'Regex').length).toBe(0)
    const m299 = methods.find((s) => s.name === 'm299')
    expect(`${m299?.lineStart}-${m299?.lineEnd}`).toBe(`${3 + 299 * 2}-${3 + 299 * 2 + 1}`)
  })
})

describe('Dart: a wrapped expression line is not a function declaration', () => {
  // HAND-DERIVED: lines counted by hand from the text below.
  const src = [
    'class Api {', // 1
    '  Duration timeout = const Duration(seconds: 5);', // 2
    '', // 3
    '  Widget build(BuildContext context) => MaterialApp(', // 4
    '        home: const HomePage(),', // 5
    '      );', // 6
    '', // 7
    '  Future<bool> ok() async =>', // 8
    '      await first() && await second(1);', // 9
    '}', // 10
    '', // 11
    'class HomePage extends StatelessWidget {', // 12
    '  const HomePage({super.key});', // 13
    '', // 14
    '  @override', // 15
    '  Widget build(BuildContext context) {', // 16
    '    return Text("x");', // 17
    '  }', // 18
    '}', // 19
    '',
  ].join('\n')

  it('keeps the arrow body of the real method and finds the members after it', async () => {
    const got = await rows('api.dart', src)
    expect(got).toContain('build:Api:4-6')
    expect(got).toContain('ok:Api:8-9')
    expect(got).toContain('HomePage::12-19')
    expect(got).toContain('build:HomePage:16-18')
  })

  it('lists no phantom function for the expression text', async () => {
    const { symbols } = await parseFixture('api.dart', src)
    const phantoms = symbols.filter((s) => s.lineStart === 5 || s.lineStart === 9 && s.name !== 'ok')
    expect(phantoms.map((s) => s.name)).toEqual([])
  })

  it('a const constructor in a class body is still a declaration, not a function', async () => {
    const { symbols } = await parseFixture('api.dart', src)
    expect(symbols.filter((s) => s.lineStart === 13 && s.kind === 'function')).toEqual([])
    expect(symbols.some((s) => s.name === 'HomePage' && s.lineStart === 12)).toBe(true)
  })

  // HAND-DERIVED: 300 members each three lines; the count of symbols bounds the work.
  it('300 repeated wrapped expressions yield exactly 300 members', async () => {
    const lines = ['class Many {']
    for (let i = 0; i < 300; i++) lines.push(`  Widget w${i}() => Box(`, '        child: const Leaf(),', '      );')
    lines.push('}', '')
    const { symbols } = await parseFixture('many.dart', lines.join('\n'))
    expect(symbols.filter((s) => s.parent === 'Many').length).toBe(300)
    const w299 = symbols.find((s) => s.name === 'w299')
    expect(`${w299?.lineStart}-${w299?.lineEnd}`).toBe(`${2 + 299 * 3}-${2 + 299 * 3 + 2}`)
  })
})

describe('Dart: a raw string ending in a backslash does not swallow the brace after it', () => {
  // HAND-DERIVED: lines counted by hand from the text below.
  const src = [
    'class PathTool {', // 1
    '  String trim(String p) {', // 2
    "    if (p.endsWith(r'\\')) {", // 3
    '      return p.substring(1);', // 4
    '    }', // 5
    '    return p;', // 6
    '  }', // 7
    '', // 8
    '  String join(String a, String b) {', // 9
    '    return a + b;', // 10
    '  }', // 11
    '', // 12
    '  int count(String s) {', // 13
    '    return s.length;', // 14
    '  }', // 15
    '}', // 16
    '', // 17
    'class After {', // 18
    '  void go() {', // 19
    '    print("go");', // 20
    '  }', // 21
    '}', // 22
    '',
  ].join('\n')

  it('spans each method and the class, and finds the class after it', async () => {
    const got = await rows('path_tool.dart', src)
    expect(got).toContain('trim:PathTool:2-7')
    expect(got).toContain('join:PathTool:9-11')
    expect(got).toContain('count:PathTool:13-15')
    expect(got).toContain('PathTool::1-16')
    expect(got).toContain('After::18-22')
    expect(got).toContain('go:After:19-21')
  })

  // HAND-DERIVED: a plain string with an escaped quote and a brace inside keeps the old reading.
  it('a plain string with an escaped quote is unchanged', async () => {
    const plain = ['class A {', '  String f() {', "    return '\\'{';", '  }', '  void g() {}', '}', ''].join('\n')
    const got = await rows('plain.dart', plain)
    expect(got).toContain('f:A:2-4')
    expect(got).toContain('g:A:5-5')
    expect(got).toContain('A::1-6')
  })

  // HAND-DERIVED: a raw string with a trailing backslash repeated 300 times; the count of methods bounds the work.
  it('300 repeated raw strings yield 300 spanned methods', async () => {
    const lines = ['class Many {']
    for (let i = 0; i < 300; i++) lines.push(`  void m${i}() {`, "    if (a.endsWith(r'\\')) {", '    }', '  }')
    lines.push('}', '')
    const { symbols } = await parseFixture('many_raw.dart', lines.join('\n'))
    expect(symbols.filter((s) => s.parent === 'Many').length).toBe(300)
    const last = symbols.find((s) => s.name === 'm299')
    expect(`${last?.lineStart}-${last?.lineEnd}`).toBe(`${2 + 299 * 4}-${2 + 299 * 4 + 3}`)
  })
})
